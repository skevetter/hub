import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Client } from "pg";
import { afterAll, beforeAll, describe, it } from "vitest";
import { testPostgresContainer } from "../../../test-utils/postgres-container.js";
import {
  MIGRATION_LOCK_KEY,
  runPostgresMigrations,
  withoutQueryTimeout,
} from "./migration-client.js";
import { createPool } from "./pool.js";

const folders: string[] = [];

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(100);
  }
  assert.fail("condition was not met in 10 seconds");
}

const ignore = () => undefined;

async function migrationsFolder(statements: readonly string[]): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "hub-migrations-"));
  folders.push(folder);
  await mkdir(join(folder, "meta"));
  await writeFile(
    join(folder, "meta", "_journal.json"),
    JSON.stringify({
      version: "7",
      dialect: "postgresql",
      entries: [
        { idx: 0, version: "7", when: 1_700_000_000_000, tag: "0000_test", breakpoints: true },
      ],
    }),
  );
  await writeFile(join(folder, "0000_test.sql"), statements.join("--> statement-breakpoint\n"));
  return folder;
}

describe("PostgreSQL migration connection", () => {
  let postgres: StartedPostgreSqlContainer;
  beforeAll(async () => {
    postgres = await testPostgresContainer().start();
  }, 120_000);
  afterAll(async () => {
    await postgres?.stop();
    await Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true })));
  });

  async function freshDatabase(statementTimeout?: string): Promise<string> {
    const name = `migrations_${randomUUID().replaceAll("-", "")}`;
    const admin = new Client({ connectionString: postgres.getConnectionUri() });
    await admin.connect();
    try {
      await admin.query(`create database ${name}`);
      if (statementTimeout !== undefined) {
        await admin.query(`alter database ${name} set statement_timeout = '${statementTimeout}'`);
      }
    } finally {
      await admin.end();
    }
    const url = new URL(postgres.getConnectionUri());
    url.pathname = `/${name}`;
    return url.toString();
  }

  it("fails when a migration older than the newest applied one was skipped", async () => {
    const connectionString = await freshDatabase();
    const folder = await migrationsFolder(["create table applied (id integer);"]);
    await runPostgresMigrations({ connectionString, migrationsFolder: folder });
    const journal = join(folder, "meta", "_journal.json");
    const entries = [
      { idx: 0, version: "7", when: 1_700_000_000_000, tag: "0000_test", breakpoints: true },
      { idx: 1, version: "7", when: 1_600_000_000_000, tag: "0001_late", breakpoints: true },
    ];
    await writeFile(journal, JSON.stringify({ version: "7", dialect: "postgresql", entries }));
    await writeFile(join(folder, "0001_late.sql"), "create table late (id integer);");

    await assert.rejects(
      runPostgresMigrations({ connectionString, migrationsFolder: folder }),
      /database migrations were skipped: 1 of 2 applied/u,
    );
  });

  it("lets a migration statement run longer than the pool's statement timeout", async () => {
    const connectionString = await freshDatabase("2s");
    const pool = createPool(connectionString);
    try {
      await assert.rejects(pool.query("select pg_sleep(4)"), /timeout/u);
    } finally {
      await pool.end();
    }
    const folder = await migrationsFolder([
      "create table slow_ok (id integer);",
      "select pg_sleep(4);",
    ]);
    await runPostgresMigrations({ connectionString, migrationsFolder: folder });
    const check = new Client({ connectionString });
    await check.connect();
    try {
      const table = await check.query<{ name: string | null }>(
        "select to_regclass('slow_ok') as name",
      );
      assert.equal(table.rows[0]?.name, "slow_ok");
    } finally {
      await check.end();
    }
  }, 60_000);

  it("ignores a query timeout given in the connection URL", async () => {
    const connectionString = await freshDatabase();
    const folder = await migrationsFolder([
      "create table url_timeout (id integer);",
      "select pg_sleep(2);",
    ]);
    const url = new URL(connectionString);
    url.searchParams.set("query_timeout", "1000");
    await runPostgresMigrations({ connectionString: url.toString(), migrationsFolder: folder });
    const check = new Client({ connectionString });
    await check.connect();
    try {
      const table = await check.query<{ name: string | null }>(
        "select to_regclass('url_timeout') as name",
      );
      assert.equal(table.rows[0]?.name, "url_timeout");
    } finally {
      await check.end();
    }
  }, 60_000);

  it("keeps the pool's limits for normal queries", async () => {
    const connectionString = await freshDatabase();
    const folder = await migrationsFolder(["create table pool_unchanged (id integer);"]);
    await runPostgresMigrations({ connectionString, migrationsFolder: folder });
    const pool = createPool(connectionString);
    try {
      assert.equal(pool.options.statement_timeout, 3_000);
      assert.equal(pool.options.query_timeout, 3_000);
      await assert.rejects(pool.query("select pg_sleep(4)"), /timeout/u);
      const shown = await pool.query<{ statement_timeout: string }>("show statement_timeout");
      assert.equal(shown.rows[0]?.statement_timeout, "3s");
    } finally {
      await pool.end();
    }
  }, 60_000);

  it("applies a migration once when two machines start together", async () => {
    const connectionString = await freshDatabase();
    const folder = await migrationsFolder([
      "create table once_only (id integer);",
      "select pg_sleep(1);",
    ]);
    await Promise.all([
      runPostgresMigrations({ connectionString, migrationsFolder: folder }),
      runPostgresMigrations({ connectionString, migrationsFolder: folder }),
    ]);
    const check = new Client({ connectionString });
    await check.connect();
    try {
      const applied = await check.query<{ count: number }>(
        "select count(*)::int as count from drizzle.__drizzle_migrations",
      );
      assert.equal(applied.rows[0]?.count, 1);
    } finally {
      await check.end();
    }
  }, 60_000);

  async function waitForUngrantedMigrationLock(session: Client): Promise<void> {
    await waitFor(async () => {
      const waiting = await session.query(
        `select 1 from pg_locks
         where locktype = 'advisory' and not granted
           and database = (select oid from pg_database where datname = current_database())
           and ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
        [MIGRATION_LOCK_KEY],
      );
      return waiting.rowCount === 1;
    });
  }

  it("waits while another session holds the migration lock", async () => {
    const connectionString = await freshDatabase();
    const folder = await migrationsFolder(["create table waited (id integer);"]);
    const holder = new Client({ connectionString });
    await holder.connect();
    let running: Promise<void> | undefined;
    try {
      await holder.query("select pg_advisory_lock(hashtextextended($1, 0))", [MIGRATION_LOCK_KEY]);
      let finished = false;
      running = (async () => {
        await runPostgresMigrations({ connectionString, migrationsFolder: folder });
        finished = true;
      })();
      running.catch(ignore);
      await waitForUngrantedMigrationLock(holder);
      assert.equal(finished, false);
      await holder.query("select pg_advisory_unlock(hashtextextended($1, 0))", [
        MIGRATION_LOCK_KEY,
      ]);
      await running;
      assert.equal(finished, true);
    } finally {
      await holder.end();
      await running?.catch(ignore);
    }
  }, 60_000);

  it("gives up waiting for the migration lock and names the holder", async () => {
    const connectionString = await freshDatabase();
    const folder = await migrationsFolder(["create table never_created (id integer);"]);
    const holder = new Client({ connectionString });
    const otherDatabase = new Client({ connectionString: await freshDatabase() });
    const twoIntegerKey = new Client({ connectionString });
    try {
      await holder.connect();
      await otherDatabase.connect();
      await twoIntegerKey.connect();
      await holder.query("select pg_advisory_lock(hashtextextended($1, 0))", [MIGRATION_LOCK_KEY]);
      // Same key bits in another database and in the two-integer namespace must not be named.
      await otherDatabase.query("select pg_advisory_lock(hashtextextended($1, 0))", [
        MIGRATION_LOCK_KEY,
      ]);
      await twoIntegerKey.query(
        `select pg_advisory_lock((h >> 32)::int, ((h << 32) >> 32)::int)
         from (select hashtextextended($1, 0) as h) as key`,
        [MIGRATION_LOCK_KEY],
      );
      const holderPid = await holder.query<{ pid: number }>("select pg_backend_pid() as pid");
      await assert.rejects(
        runPostgresMigrations({ connectionString, migrationsFolder: folder, lockWaitMs: 1_000 }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(
            error.message,
            new RegExp(
              `^Timed out after 1000 ms waiting for the migration lock, held by backend pid ${holderPid.rows[0]?.pid} \\(state`,
              "u",
            ),
          );
          return true;
        },
      );
      const created = await holder.query<{ name: string | null }>(
        "select to_regclass('never_created') as name",
      );
      assert.equal(created.rows[0]?.name, null);
    } finally {
      await Promise.all([holder.end(), otherDatabase.end(), twoIntegerKey.end()]);
    }
  }, 60_000);

  it("fails a migration statement that waits too long for a table lock", async () => {
    const connectionString = await freshDatabase();
    const folder = await migrationsFolder(["alter table blocked add column extra integer;"]);
    const holder = new Client({ connectionString });
    await holder.connect();
    try {
      await holder.query("create table blocked (id integer)");
      await holder.query("begin");
      await holder.query("lock table blocked in access exclusive mode");
      const started = Date.now();
      await assert.rejects(
        runPostgresMigrations({
          connectionString,
          migrationsFolder: folder,
          statementLockWaitMs: 1_000,
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(String(error.cause), /lock timeout/u);
          return true;
        },
      );
      assert.ok(Date.now() - started < 30_000);
      await holder.query("rollback");
      const columns = await holder.query(
        "select 1 from information_schema.columns where table_name = 'blocked' and column_name = 'extra'",
      );
      assert.equal(columns.rowCount, 0);
    } finally {
      await holder.end();
    }
  }, 60_000);

  it("releases the lock and the connection when a migration fails", async () => {
    const connectionString = await freshDatabase();
    const folder = await migrationsFolder(["select 1 from table_that_does_not_exist;"]);
    await assert.rejects(
      runPostgresMigrations({ connectionString, migrationsFolder: folder }),
      /Failed query/u,
    );
    const check = new Client({ connectionString });
    await check.connect();
    try {
      await waitFor(async () => {
        const others = await check.query(
          "select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()",
        );
        return others.rowCount === 0;
      });
      const lock = await check.query<{ acquired: boolean }>(
        "select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired",
        [MIGRATION_LOCK_KEY],
      );
      assert.equal(lock.rows[0]?.acquired, true);
    } finally {
      await check.end();
    }
  }, 60_000);
});

describe("withoutQueryTimeout", () => {
  it("removes only the query_timeout pair and leaves the rest as written", () => {
    const base = "postgresql://hub:p%2Bss%40w@db.internal:5432/hub";
    assert.equal(withoutQueryTimeout(base), base);
    assert.equal(withoutQueryTimeout(`${base}?query_timeout=1000`), base);
    assert.equal(
      withoutQueryTimeout(
        `${base}?application_name=Hub%20Worker&query_timeout=1000&sslmode=require`,
      ),
      `${base}?application_name=Hub%20Worker&sslmode=require`,
    );
    assert.equal(
      withoutQueryTimeout(`${base}?host=/var/run/postgresql&options=-c%20lock_timeout%3D5s`),
      `${base}?host=/var/run/postgresql&options=-c%20lock_timeout%3D5s`,
    );
  });
});
