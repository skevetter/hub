import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, beforeAll, beforeEach, describe, it, vi } from "vitest";
import { testPostgresContainer } from "../test-utils/postgres-container.js";
import { DatabaseUnavailableError } from "./errors.js";
import { createTestDatabase } from "./test-utils/embedded.js";
import { createDatabase } from "./pg.js";
import { postgresDatabaseRuntime, type DatabaseRuntime } from "./runtime/index.js";
import type { Database } from "./types.js";

describe.each(["memory", "PostgreSQL"])("%s daemon presence", (backend) => {
  const organizationId = "daemon-presence";
  let database: Database;
  let runtime: DatabaseRuntime | undefined;
  let postgres: StartedPostgreSqlContainer | undefined;
  let daemonId: string;

  beforeAll(async () => {
    if (backend === "memory") {
      database = await createTestDatabase({ organizationIds: [organizationId] });
      return;
    }
    postgres = await testPostgresContainer().start();
    const bundle = await postgresDatabaseRuntime(postgres.getConnectionUri());
    runtime = bundle.runtime;
    await runtime.migrate();
    await runtime.query("insert into organization (id, name, slug) values ($1, $1, $1)", [
      organizationId,
    ]);
    database = createDatabase(runtime, bundle.locks);
  }, 120_000);

  afterAll(async () => {
    try {
      await runtime?.close();
    } finally {
      await postgres?.stop();
    }
  }, 120_000);

  beforeEach(async () => {
    daemonId = await enrollDaemon(database, organizationId);
  });

  it("records the last close only for the connection that owns the row", async () => {
    const older = randomUUID();
    const current = randomUUID();
    await database.setDaemonPresence(daemonId, "connected", older);
    await database.setDaemonPresence(daemonId, "connected", current);

    await database.recordDaemonClose(daemonId, older, { code: 1006, reason: "peer" });
    const ignored = await database.findDaemonById(daemonId);
    assert.equal(ignored?.lastCloseCode, null);
    assert.equal(ignored?.lastCloseReason, null);

    await database.recordDaemonClose(daemonId, current, {
      code: 1001,
      reason: "server shutdown",
    });
    const recorded = await database.findDaemonById(daemonId);
    assert.equal(recorded?.lastCloseCode, 1001);
    assert.equal(recorded?.lastCloseReason, "server shutdown");
    assert.equal(recorded?.presence, "connected");
  });

  it("records nothing for a daemon without an owning connection", async () => {
    await database.recordDaemonClose(daemonId, randomUUID(), { code: 1006, reason: "peer" });
    assert.equal((await database.findDaemonById(daemonId))?.lastCloseCode, null);

    const first = randomUUID();
    await database.setDaemonPresence(daemonId, "connected", first);
    await database.recordDaemonClose(daemonId, first, { code: 1006, reason: "peer" });
    await database.setDaemonPresence(daemonId, "offline", first);

    await database.recordDaemonClose(daemonId, first, { code: 4001, reason: "replaced" });

    const record = await database.findDaemonById(daemonId);
    assert.equal(record?.presence, "offline");
    assert.equal(record?.lastCloseCode, 1006);
    assert.equal(record?.lastCloseReason, "peer");
  });

  it("keeps the last close through a reconnect and a late stale close", async () => {
    const first = randomUUID();
    const second = randomUUID();
    await database.setDaemonPresence(daemonId, "connected", first);
    await database.recordDaemonClose(daemonId, first, { code: 1006, reason: "peer" });
    await database.setDaemonPresence(daemonId, "offline", first);
    await database.setDaemonPresence(daemonId, "connected", second);

    await database.recordDaemonClose(daemonId, first, { code: 4001, reason: "replaced" });

    const record = await database.findDaemonById(daemonId);
    assert.equal(record?.presence, "connected");
    assert.equal(record?.lastCloseCode, 1006);
    assert.equal(record?.lastCloseReason, "peer");
  });

  it("ignores a late close from an older connection after reconnect", async () => {
    const older = randomUUID();
    const current = randomUUID();
    await database.setDaemonPresence(daemonId, "connected", older);
    await database.setDaemonPresence(daemonId, "connected", current);
    const before = await database.findDaemonById(daemonId);

    await database.setDaemonPresence(daemonId, "offline", older);

    const after = await database.findDaemonById(daemonId);
    assert.equal(after?.presence, "connected");
    assert.deepEqual(after, before);
  });

  it("does not record presence for a revoked daemon", async () => {
    assert.equal(await database.revokeDaemon(daemonId), true);

    await database.setDaemonPresence(daemonId, "connected", randomUUID());

    const revoked = await database.findDaemonById(daemonId);
    assert.equal(revoked?.status, "revoked");
    assert.equal(revoked.presence, "offline");
  });

  it("closes the current connection and clears its id", async () => {
    const current = randomUUID();
    await database.setDaemonPresence(daemonId, "connected", current);
    await database.setDaemonPresence(daemonId, "offline", current);
    const disconnected = await database.findDaemonById(daemonId);
    assert.equal(disconnected?.presence, "offline");
    assert.ok(disconnected.disconnectedAt);
    await database.setDaemonPresence(daemonId, "offline", current);
    assert.deepEqual(await database.findDaemonById(daemonId), disconnected);
  });

  it("allows an id-less close only for legacy presence", async () => {
    if (runtime === undefined) {
      await database.setDaemonPresence(daemonId, "connected");
    } else {
      await runtime.query("update daemons set presence = 'connected' where id = $1", [daemonId]);
    }
    await database.setDaemonPresence(daemonId, "offline", randomUUID());
    assert.equal((await database.findDaemonById(daemonId))?.presence, "connected");
    await database.setDaemonPresence(daemonId, "offline");
    assert.equal((await database.findDaemonById(daemonId))?.presence, "offline");

    await database.setDaemonPresence(daemonId, "connected", randomUUID());
    await database.setDaemonPresence(daemonId, "offline");
    assert.equal((await database.findDaemonById(daemonId))?.presence, "connected");
  });

  it("ignores stale closes across two interleaved reconnects", async () => {
    const first = randomUUID();
    const second = randomUUID();
    const third = randomUUID();
    await database.setDaemonPresence(daemonId, "connected", first);
    await database.setDaemonPresence(daemonId, "connected", second);
    await database.setDaemonPresence(daemonId, "offline", first);
    assert.equal((await database.findDaemonById(daemonId))?.presence, "connected");

    await database.setDaemonPresence(daemonId, "connected", third);
    const before = await database.findDaemonById(daemonId);
    await database.setDaemonPresence(daemonId, "offline", second);
    await database.setDaemonPresence(daemonId, "offline", first);
    assert.deepEqual(await database.findDaemonById(daemonId), before);

    await database.setDaemonPresence(daemonId, "offline", third);
    assert.equal((await database.findDaemonById(daemonId))?.presence, "offline");
  });

  it.skipIf(backend !== "PostgreSQL")(
    "checks ownership and closes in a single SQL statement",
    async () => {
      assert.ok(runtime);
      const current = randomUUID();
      await database.setDaemonPresence(daemonId, "connected", current);
      const query = vi.spyOn(runtime, "query");
      try {
        await database.setDaemonPresence(daemonId, "offline", current);
        assert.equal(query.mock.calls.length, 1);
        const [statement, params] = query.mock.calls[0] ?? [];
        assert.match(
          statement ?? "",
          /^update daemons\b.*where id = \$1 and connection_id is not distinct from \$2$/isu,
        );
        assert.deepEqual(params, [daemonId, current]);
      } finally {
        query.mockRestore();
      }
    },
  );

  it("closes only a confirmed or possible owner", async () => {
    const former = randomUUID();
    const possible = randomUUID();
    const current = randomUUID();
    await database.setDaemonPresence(daemonId, "connected", current);
    await database.setDaemonPresence(daemonId, "offline", former, [possible]);
    assert.equal((await database.findDaemonById(daemonId))?.presence, "connected");

    await database.setDaemonPresence(daemonId, "offline", former, [possible, current]);
    assert.equal((await database.findDaemonById(daemonId))?.presence, "offline");
  });

  it.skipIf(backend !== "PostgreSQL")(
    "rolls back a connected update when its acknowledgement is lost",
    async () => {
      const postgresRuntime = runtime;
      assert.ok(postgresRuntime);
      const former = randomUUID();
      const replacement = randomUUID();
      await database.setDaemonPresence(daemonId, "connected", former);

      const failure = new DatabaseUnavailableError("database query timed out");
      const statements: string[] = [];
      const intercept = loseUpdateAcknowledgement(postgresRuntime, failure, statements);
      try {
        await assert.rejects(
          database.setDaemonPresence(daemonId, "connected", replacement),
          failure,
        );
      } finally {
        intercept.mockRestore();
      }

      assert.deepEqual(statements, ["rollback"]);
      await database.setDaemonPresence(daemonId, "offline", replacement);
      assert.equal((await database.findDaemonById(daemonId))?.presence, "connected");
      await database.setDaemonPresence(daemonId, "offline", former);
      assert.equal((await database.findDaemonById(daemonId))?.presence, "offline");
    },
  );

  it.skipIf(backend !== "PostgreSQL")(
    "records a close for an owner whose commit is still in flight, and skips it on rollback",
    async () => {
      assert.ok(runtime);
      const former = randomUUID();
      const candidate = randomUUID();
      await database.setDaemonPresence(daemonId, "connected", former);
      for (const commit of [false, true]) {
        const changed = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const writing = runtime
          .transaction(async (client) => {
            await client.query(`update daemons set connection_id = $2 where id = $1`, [
              daemonId,
              candidate,
            ]);
            changed.resolve();
            await release.promise;
            if (!commit) throw new Error("rollback");
          })
          .catch(() => undefined);
        await Promise.race([changed.promise, writing]);
        const closing = database.recordDaemonClose(daemonId, candidate, {
          code: 1006,
          reason: "peer",
        });
        try {
          await vi.waitFor(async () => {
            const lock = await runtime?.query(
              `select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like 'with candidate_owner%'`,
            );
            assert.equal(lock?.rowCount, 1);
          });
        } finally {
          release.resolve();
          await Promise.all([writing, closing]);
        }
        const record = await database.findDaemonById(daemonId);
        assert.equal(record?.lastCloseCode, commit ? 1006 : null);
        assert.equal(record?.lastCloseReason, commit ? "peer" : null);
      }
    },
  );

  it.skipIf(backend !== "PostgreSQL")(
    "waits for a possible owner to commit before comparing",
    async () => {
      assert.ok(runtime);
      const former = randomUUID();
      const candidate = randomUUID();
      await database.setDaemonPresence(daemonId, "connected", former);
      const changed = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const writing = runtime.transaction(async (client) => {
        await client.query(`update daemons set connection_id = $2 where id = $1`, [
          daemonId,
          candidate,
        ]);
        changed.resolve();
        await release.promise;
      });
      await Promise.race([changed.promise, writing]);
      const closing = database.setDaemonPresence(daemonId, "offline", undefined, [candidate]);
      try {
        await vi.waitFor(async () => {
          const lock = await runtime?.query(
            `select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like 'with candidate_owner%'`,
          );
          assert.equal(lock?.rowCount, 1);
        });
      } finally {
        release.resolve();
        await Promise.all([writing, closing]);
      }
      assert.equal((await database.findDaemonById(daemonId))?.presence, "offline");
    },
  );
});

function loseUpdateAcknowledgement(runtime: DatabaseRuntime, failure: Error, statements: string[]) {
  const transaction = runtime.transaction.bind(runtime);
  return vi.spyOn(runtime, "transaction").mockImplementationOnce((operation) =>
    transaction(async (client) => {
      const query = client.query.bind(client);
      const intercepted = vi.spyOn(client, "query").mockImplementationOnce(async (sql, params) => {
        await query(sql, params);
        throw failure;
      });
      try {
        return await operation(client);
      } finally {
        intercepted.mockImplementation(async (sql, params) => {
          statements.push(sql);
          return query(sql, params);
        });
      }
    }),
  );
}

async function enrollDaemon(database: Database, organizationId: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await database.issueEnrollmentToken({
    id,
    verifier: id,
    organizationId,
    expiresAt: new Date(now.getTime() + 60_000),
    consumedAt: null,
  });
  const daemon = await database.enrollDaemon({
    daemonId: id,
    tokenVerifier: id,
    idempotencyKey: id,
    serverId: id,
    daemonPublicKey: id,
    credentialVerifier: id,
    permissions: ["hub.execute"],
    now,
  });
  assert.ok(daemon && "id" in daemon);
  return daemon.id;
}
