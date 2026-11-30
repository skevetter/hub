import assert from "node:assert/strict";
import type { PostgreSqlContainer } from "@testcontainers/postgresql";
import { testPostgresContainer } from "../test-utils/postgres-container.js";
import { afterAll, beforeAll, describe, it } from "vitest";
import { createMemoryDatabase } from "./memory.js";
import { createPostgresTestRuntime } from "./test-utils/runtime.js";
import {
  seedTerminalNotification,
  TERMINAL_LEASE_MS,
  TERMINAL_TEST_ORG,
} from "./test-utils/terminal-notification.js";
import type { Database } from "./types.js";

const NOW = new Date();
const at = (offset: number) => new Date(NOW.getTime() + offset);

async function claim(database: Database, claimedAt = NOW) {
  const id = await seedTerminalNotification(database, claimedAt);
  const claimed = await database.claimPendingWorkflowRunTerminalNotification(
    claimedAt,
    TERMINAL_LEASE_MS,
  );
  assert.equal(claimed?.id, id);
  assert.equal(claimed.terminalNotificationAttempts, 1);
  return { id, generation: claimed.terminalNotificationGeneration };
}

function retryTests(getDatabase: () => Database) {
  it("counts claims and skips notifications until due or after abandonment", async () => {
    const database = getDatabase();
    const { id, generation } = await claim(database);
    const due = at(60_000);
    assert.equal(await database.retryWorkflowRunTerminalNotification(id, generation, due), true);
    assert.equal(
      await database.claimPendingWorkflowRunTerminalNotification(at(59_999), TERMINAL_LEASE_MS),
      undefined,
    );
    const run = await database.claimPendingWorkflowRunTerminalNotification(due, TERMINAL_LEASE_MS);
    assert.equal(run?.id, id);
    assert.equal(run.terminalNotificationAttempts, 2);
    assert.equal(run.terminalNotificationGeneration, generation + 1);
    assert.equal(
      await database.abandonWorkflowRunTerminalNotification(id, generation + 1, due),
      true,
    );
    assert.equal(
      await database.claimPendingWorkflowRunTerminalNotification(at(120_000), TERMINAL_LEASE_MS),
      undefined,
    );
    const abandoned = await database.findTriggerRunById(id);
    assert.ok(abandoned?.outcome === "accepted");
    assert.deepEqual(abandoned.terminalNotificationAbandonedAt, due);
    assert.equal(abandoned.terminalNotificationLeaseExpiresAt, null);
    assert.equal(abandoned.terminalNotificationNextAttemptAt, null);
    assert.equal(abandoned.terminalNotificationPendingAt, null);
  });

  it("fences retry and abandonment from a stale claim", async () => {
    const database = getDatabase();
    const { id, generation } = await claim(database);
    const next = await database.claimPendingWorkflowRunTerminalNotification(
      at(30_000),
      TERMINAL_LEASE_MS,
    );
    assert.equal(next?.terminalNotificationGeneration, generation + 1);
    assert.equal(
      await database.retryWorkflowRunTerminalNotification(id, generation, at(120_000)),
      false,
    );
    assert.equal(
      await database.abandonWorkflowRunTerminalNotification(id, generation, at(31_000)),
      false,
    );
    assert.equal(await database.ownsWorkflowRunTerminalNotification(id, generation + 1), true);
    assert.deepEqual(await database.findTriggerRunById(id), next);
    await database.markWorkflowRunTerminalNotificationDelivered(
      id,
      generation + 1,
      at(31_000),
      null,
    );
    assert.equal(
      await database.retryWorkflowRunTerminalNotification(id, generation + 1, at(120_000)),
      false,
    );
    assert.equal(
      await database.abandonWorkflowRunTerminalNotification(id, generation + 1, at(31_000)),
      false,
    );
  });
}

function renewalTests(getDatabase: () => Database) {
  it("skips excluded runs when claiming an expired lease", async () => {
    const database = getDatabase();
    const first = await claim(database);
    const second = await claim(database);
    const later = at(2 * TERMINAL_LEASE_MS);
    const claimed = await database.claimPendingWorkflowRunTerminalNotification(
      later,
      TERMINAL_LEASE_MS,
      [first.id],
    );
    assert.equal(claimed?.id, second.id);
    assert.equal(claimed.terminalNotificationGeneration, second.generation + 1);
    assert.equal(
      await database.claimPendingWorkflowRunTerminalNotification(later, TERMINAL_LEASE_MS, [
        first.id,
        second.id,
      ]),
      undefined,
    );
    for (const run of [first.id, second.id]) {
      await database.markWorkflowRunTerminalNotificationDelivered(
        run,
        run === first.id ? first.generation : second.generation + 1,
        later,
        null,
      );
    }
  });

  it("extends a claim beyond its original expiry without changing generation", async () => {
    const database = getDatabase();
    const { id, generation } = await claim(database);
    assert.equal(
      await database.renewWorkflowRunTerminalNotification(
        id,
        generation,
        at(10_000),
        TERMINAL_LEASE_MS,
      ),
      true,
    );
    assert.equal(
      await database.claimPendingWorkflowRunTerminalNotification(at(30_000), TERMINAL_LEASE_MS),
      undefined,
    );
    assert.equal(await database.ownsWorkflowRunTerminalNotification(id, generation), true);
    await database.markWorkflowRunTerminalNotificationDelivered(id, generation, at(39_999), null);
  });

  it("refuses a stale generation and leaves the lease unchanged", async () => {
    const database = getDatabase();
    const { id, generation } = await claim(database);
    assert.equal(
      await database.renewWorkflowRunTerminalNotification(
        id,
        generation - 1,
        at(10_000),
        TERMINAL_LEASE_MS,
      ),
      false,
    );
    const replay = await database.claimPendingWorkflowRunTerminalNotification(
      at(30_000),
      TERMINAL_LEASE_MS,
    );
    assert.equal(replay?.id, id);
    assert.equal(replay.terminalNotificationGeneration, generation + 1);
    await database.markWorkflowRunTerminalNotificationDelivered(
      id,
      generation + 1,
      at(30_000),
      null,
    );
  });

  it("renews after expiry while nobody re-claimed, keeping the generation", async () => {
    const database = getDatabase();
    const { id, generation } = await claim(database);
    for (const offset of [30_000, 45_000]) {
      assert.equal(
        await database.renewWorkflowRunTerminalNotification(
          id,
          generation,
          at(offset),
          TERMINAL_LEASE_MS,
        ),
        true,
      );
    }
    assert.equal(
      await database.claimPendingWorkflowRunTerminalNotification(at(74_999), TERMINAL_LEASE_MS),
      undefined,
    );
    await database.markWorkflowRunTerminalNotificationDelivered(id, generation, at(60_000), null);
    assert.equal(
      await database.claimPendingWorkflowRunTerminalNotification(at(200_000), TERMINAL_LEASE_MS),
      undefined,
    );
  });

  it("fences out the old holder once an expired lease is re-claimed", async () => {
    const database = getDatabase();
    const { id, generation } = await claim(database);
    const replay = await database.claimPendingWorkflowRunTerminalNotification(
      at(30_000),
      TERMINAL_LEASE_MS,
    );
    assert.equal(replay?.terminalNotificationGeneration, generation + 1);
    assert.equal(
      await database.renewWorkflowRunTerminalNotification(
        id,
        generation,
        at(31_000),
        TERMINAL_LEASE_MS,
      ),
      false,
    );
    await database.markWorkflowRunTerminalNotificationDelivered(id, generation, at(31_000), null);
    assert.equal(await database.ownsWorkflowRunTerminalNotification(id, generation + 1), true);
    assert.equal(
      await database.renewWorkflowRunTerminalNotification(
        id,
        generation + 1,
        at(31_000),
        TERMINAL_LEASE_MS,
      ),
      true,
    );
    await database.markWorkflowRunTerminalNotificationDelivered(
      id,
      generation + 1,
      at(32_000),
      null,
    );
    assert.equal(
      await database.claimPendingWorkflowRunTerminalNotification(at(200_000), TERMINAL_LEASE_MS),
      undefined,
    );
  });

  it("still owns after expiry while nobody re-claimed, and loses ownership at a re-claim", async () => {
    const database = getDatabase();
    const { id, generation } = await claim(database, at(-120_000));
    assert.equal(await database.ownsWorkflowRunTerminalNotification(id, generation), true);
    assert.equal(await database.ownsWorkflowRunTerminalNotification(id, generation - 1), false);
    const replay = await database.claimPendingWorkflowRunTerminalNotification(
      at(-60_000),
      TERMINAL_LEASE_MS,
    );
    assert.equal(replay?.terminalNotificationGeneration, generation + 1);
    assert.equal(await database.ownsWorkflowRunTerminalNotification(id, generation), false);
    assert.equal(await database.ownsWorkflowRunTerminalNotification(id, generation + 1), true);
    await database.markWorkflowRunTerminalNotificationDelivered(
      id,
      generation + 1,
      at(31_000),
      null,
    );
    assert.equal(await database.ownsWorkflowRunTerminalNotification(id, generation + 1), false);
  });

  it("refuses renewal after delivery or payload expiry", async () => {
    const database = getDatabase();
    const { id, generation } = await claim(database);
    await database.markWorkflowRunTerminalNotificationDelivered(id, generation, at(1_000), null);
    assert.equal(
      await database.renewWorkflowRunTerminalNotification(
        id,
        generation,
        at(2_000),
        TERMINAL_LEASE_MS,
      ),
      false,
    );
    assert.equal(await database.expireRunPayloadChunk(id, at(60_000), at(60_000)), "expiring");
    assert.equal(await database.expireRunPayloadChunk(id, at(60_000), at(60_000)), "expiring");
    assert.equal(await database.expireRunPayloadChunk(id, at(60_000), at(60_000)), "expired");
    assert.equal(
      await database.renewWorkflowRunTerminalNotification(
        id,
        generation,
        at(60_000),
        TERMINAL_LEASE_MS,
      ),
      false,
    );
  });
}

describe("memory terminal notification renewal", () => {
  const database = () =>
    createMemoryDatabase({ organizationIds: [TERMINAL_TEST_ORG], now: () => NOW });
  renewalTests(database);
  retryTests(database);
});

describe("Postgres terminal notification renewal", () => {
  let postgres: Awaited<ReturnType<PostgreSqlContainer["start"]>> | undefined;
  let store: Awaited<ReturnType<typeof createPostgresTestRuntime>>;
  beforeAll(async () => {
    postgres = await testPostgresContainer().start();
    store = await createPostgresTestRuntime(postgres.getConnectionUri());
    await store.runtime.query("insert into organization (id, name, slug) values ($1, $1, $1)", [
      TERMINAL_TEST_ORG,
    ]);
  }, 120_000);
  afterAll(async () => {
    await store?.runtime.close();
    await postgres?.stop();
  }, 120_000);

  renewalTests(() => store.database);
  retryTests(() => store.database);

  it("checks delivery and payload expiry even when the lease is active", async () => {
    const { database, runtime } = store;
    const { id, generation } = await claim(database);
    await runtime.query(
      `update trigger_runs set payload_expiry_state = 'expiring',
         payload_expired_at = $2, payload_summary = '{}' where id = $1`,
      [id, at(1_000)],
    );
    assert.equal(
      await database.renewWorkflowRunTerminalNotification(
        id,
        generation,
        at(1_000),
        TERMINAL_LEASE_MS,
      ),
      false,
    );
    await runtime.query(
      `update trigger_runs set payload_expiry_state = null, payload_expired_at = null,
         payload_summary = null, terminal_notification_delivered_at = $2 where id = $1`,
      [id, at(1_000)],
    );
    assert.equal(
      await database.renewWorkflowRunTerminalNotification(
        id,
        generation,
        at(2_000),
        TERMINAL_LEASE_MS,
      ),
      false,
    );
  });
});
