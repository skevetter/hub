import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";
import { createDatabase } from "../../db/pg.js";
import { postgresDatabaseRuntime, type DatabaseRuntime } from "../../db/runtime/index.js";
import { drainReceiptSweep } from "../../db/test-utils/receipt-expiry.js";
import { NOW, OLD } from "../../db/test-utils/receipt-proof-fixture.js";
import {
  TIMELINE_ORGANIZATION as organizationId,
  createTimelinePostgresHarness,
} from "../../db/test-utils/run-timeline-postgres.js";
import { testPostgresContainer } from "../../test-utils/postgres-container.js";
import { createWebhookSource } from "../../triggers/github/webhook.js";
import { WebhookSpool } from "../../triggers/github/webhook-spool.js";
import { createGitHubLifecycle } from "./lifecycle.js";

const owner = { providerApplicationId: "fixture-app", configurationVersion: 1 };

it.each(["pool exhaustion", "connection loss"] as const)(
  "buffers a Drizzle lifecycle delivery on %s",
  async (fault) => {
    const postgres = await testPostgresContainer().start();
    const directory = await mkdtemp(join(tmpdir(), "hub-lifecycle-spool-"));
    try {
      const { runtime, locks } = await postgresDatabaseRuntime(postgres.getConnectionUri(), {
        max: 1,
        acquireTimeoutMs: 100,
      });
      try {
        await runtime.migrate();
        const recover = await interruptLifecycleIntake(runtime, fault);
        try {
          await verifyLifecycleSpool({
            runtime,
            database: createDatabase(runtime, locks),
            directory,
            recover,
          });
        } finally {
          await recover();
        }
      } finally {
        await runtime.close();
      }
    } finally {
      await postgres.stop();
      await rm(directory, { recursive: true, force: true });
    }
  },
  120_000,
);

async function interruptLifecycleIntake(
  runtime: DatabaseRuntime,
  fault: "pool exhaustion" | "connection loss",
): Promise<() => Promise<void>> {
  if (fault === "pool exhaustion") return holdOnlyClient(runtime);
  await runtime.query(`
    create function disconnect_receipt_writer() returns trigger language plpgsql as $$
    begin
      perform pg_terminate_backend(pg_backend_pid());
      return new;
    end;
    $$;
    create trigger disconnect_receipt_writer before insert on github_installation_syncs
      for each row execute function disconnect_receipt_writer();
  `);
  return async () => {
    await runtime.query(
      "drop trigger if exists disconnect_receipt_writer on github_installation_syncs",
    );
  };
}

async function holdOnlyClient(runtime: DatabaseRuntime): Promise<() => Promise<void>> {
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const held = runtime.transaction(async () => {
    entered.resolve();
    await release.promise;
  });
  await Promise.race([entered.promise, held]);
  return async () => {
    release.resolve();
    await held;
  };
}

async function verifyLifecycleSpool({
  runtime,
  database,
  directory,
  recover,
}: {
  runtime: DatabaseRuntime;
  database: ReturnType<typeof createDatabase>;
  directory: string;
  recover: () => Promise<void>;
}): Promise<void> {
  const spool = new WebhookSpool({ directory, enabled: true, maxBytes: 10_000, maxFiles: 5 });
  const secret = "test-lifecycle-secret";
  const deliveryId = "postgres-lifecycle-outage";
  const source = createWebhookSource(secret, {
    spool,
    replay: true,
    providerApplicationId: owner.providerApplicationId,
    accept: async () => assert.fail("installation event reached workflow intake"),
    async applyLifecycle(input) {
      await database.claimGitHubLifecycleReceipt({
        ...input,
        providerApplicationId: owner.providerApplicationId,
      });
    },
  });
  const timers = vi.spyOn(globalThis, "setTimeout");
  const handler = async () => assert.fail("installation event reached a trigger handler");
  try {
    assert.equal((await source.handle(signedInstallation(secret, deliveryId))).status, 200);
    assert.equal((await spool.entries()).length, 1);
    await source.start(handler);
    await vi.waitFor(() => assert.ok(timers.mock.calls.some(([, delay]) => delay === 60_000)));
    assert.equal((await spool.entries()).length, 1);
    await source.stop();
    await recover();
    await source.start(handler);
    await vi.waitFor(async () => assert.deepEqual(await spool.entries(), []));
    const receipt = await runtime.query(
      "select 1 from github_installation_syncs where delivery_id = $1",
      [deliveryId],
    );
    assert.equal(receipt.rowCount, 1);
  } finally {
    timers.mockRestore();
    await source.stop();
  }
}

function signedInstallation(secret: string, deliveryId: string): Request {
  const body = JSON.stringify({ installation: { id: 42 } });
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  return new Request("https://hub.test/webhook", {
    method: "POST",
    headers: {
      "X-GitHub-Delivery": deliveryId,
      "X-GitHub-Event": "installation",
      "X-Hub-Signature-256": `sha256=${signature}`,
    },
    body,
  });
}

async function bindInstallation(runtime: DatabaseRuntime, installationId: number): Promise<void> {
  await runtime.query(
    `insert into github_connections
      (organization_id, installation_id, slug, account_id, account_login, account_type, status, provider_application_id)
     values ($1, $2, 'github', 'account', 'acme', 'Organization', 'active', $3)`,
    [organizationId, installationId, owner.providerApplicationId],
  );
  await runtime.query(
    `insert into runtime_provider_activation(provider, provider_application_id, configuration_version)
     values ('github', $1, $2)`,
    [owner.providerApplicationId, owner.configurationVersion],
  );
}

it("finds a due GitHub sync when Node's clock lags PostgreSQL", async () => {
  const harness = await createTimelinePostgresHarness();
  const { database, runtime } = harness;
  try {
    const installationId = 42;
    await bindInstallation(runtime, installationId);
    const claim = await database.claimGitHubLifecycleReceipt({
      providerApplicationId: owner.providerApplicationId,
      installationId,
      deliveryId: "clock-skew-delivery",
      signatureHash: "clock-skew-signature",
      source: "github.installation",
      payload: {},
      receivedAt: OLD,
    });
    const { rows } = await runtime.query<{ nowMs: number }>(
      `select (extract(epoch from statement_timestamp()) * 1000)::float8 as "nowMs"`,
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(rows[0]!.nowMs - 5_000);
    const [pending] = await database.pendingGitHubInstallationSyncs(owner);
    assert.equal(pending?.installationSyncId, claim.installationSyncId);
  } finally {
    vi.useRealTimers();
    await harness.close();
  }
}, 120_000);

it("skips a selected GitHub sync that settles and expires before it obtains the installation lock", async () => {
  const harness = await createTimelinePostgresHarness();
  const { database, runtime } = harness;
  const seenPending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const event = {
    installationId: 42,
    deliveryId: "fixture-lifecycle-delivery",
    signatureHash: "fixture-lifecycle-signature",
    source: "github.installation",
    payload: { body: "fixture-lifecycle-body" },
    receivedAt: OLD,
  };
  const getInstallation = vi.fn(async () => ({ status: "absent" as const }));
  const lifecycle = createGitHubLifecycle(
    database,
    { getInstallation },
    {
      listInstallationRepositories: async () => assert.fail("unexpected repository request"),
    },
    owner,
  );
  try {
    await bindInstallation(runtime, event.installationId);
    const listPending = database.pendingGitHubInstallationSyncs.bind(database);
    vi.spyOn(database, "pendingGitHubInstallationSyncs").mockImplementation(async (...args) => {
      const pending = await listPending(...args);
      if (args[1] === undefined && pending.length > 0) {
        seenPending.resolve();
        await release.promise;
      }
      return pending;
    });
    const other = await harness.connect();
    await lifecycle.accept(event);
    await seenPending.promise;
    const [claim] = await other.database.pendingGitHubInstallationSyncs(owner);
    assert.ok(claim);
    await database.synchronizeGitHubInstallation(event.installationId, () =>
      other.database.applyGitHubInstallationSync(owner, claim, {
        status: "absent",
        removeBinding: false,
      }),
    );
    await other.runtime.query(
      "update github_installation_syncs set settled_at = $1 where id = $2",
      [OLD, claim.installationSyncId],
    );
    const report = await drainReceiptSweep(other.database, NOW);
    assert.equal(report.receiptApply.installationSync.applied, 1);
    assert.equal(report.receiptApply.lifecycleAuditCopy.applied, 1);
    const receipt = await other.database.findProviderEventReceiptByDeliveryId(
      event.deliveryId,
      organizationId,
    );
    assert.equal(receipt?.payloadExpiryState, "expired");
    await lifecycle.accept(event);
    release.resolve();
    await lifecycle.stop();
    assert.equal(getInstallation.mock.calls.length, 0);
    assert.deepEqual(await listPending(owner), []);
  } finally {
    release.resolve();
    await lifecycle.stop();
    await harness.close();
  }
}, 120_000);
