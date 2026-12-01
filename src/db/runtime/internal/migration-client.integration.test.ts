import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Client } from "pg";
import { afterAll, beforeAll, describe, it } from "vitest";
import { testPostgresContainer } from "../../../test-utils/postgres-container.js";
import { MIGRATION_LOCK_KEY, runPostgresMigrations } from "./migration-client.js";
import { createPool } from "./pool.js";

async function migrationsFolder(statements: readonly string[]): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "hub-migrations-"));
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
  });

  async function freshDatabase(): Promise<string> {
    const name = `migrations_${randomUUID().replaceAll("-", "")}`;
    const admin = new Client({ connectionString: postgres.getConnectionUri() });
    await admin.connect();
    try {
      await admin.query(`create database ${name}`);
    } finally {
      await admin.end();
    }
    const url = new URL(postgres.getConnectionUri());
    url.pathname = `/${name}`;
    return url.toString();
  }

  it("lets a migration statement run longer than the pool's statement timeout", async () => {
    const connectionString = await freshDatabase();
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

  it("waits while another session holds the migration lock", async () => {
    const connectionString = await freshDatabase();
    const folder = await migrationsFolder(["create table waited (id integer);"]);
    const holder = new Client({ connectionString });
    await holder.connect();
    try {
      await holder.query("select pg_advisory_lock(hashtextextended($1, 0))", [MIGRATION_LOCK_KEY]);
      let finished = false;
      const running = (async () => {
        await runPostgresMigrations({ connectionString, migrationsFolder: folder });
        finished = true;
      })();
      await delay(1_000);
      assert.equal(finished, false);
      await holder.query("select pg_advisory_unlock(hashtextextended($1, 0))", [
        MIGRATION_LOCK_KEY,
      ]);
      await running;
      assert.equal(finished, true);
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
      const lock = await check.query<{ acquired: boolean }>(
        "select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired",
        [MIGRATION_LOCK_KEY],
      );
      assert.equal(lock.rows[0]?.acquired, true);
      const others = await check.query<{ count: number }>(
        "select count(*)::int as count from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()",
      );
      assert.equal(others.rows[0]?.count, 0);
    } finally {
      await check.end();
    }
  }, 60_000);
});
