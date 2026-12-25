import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { seedRun } from "../db/test-utils/seed-run.js";
import { testDeliveryPrefix, testOf } from "../reruns/delivery.js";
import { recordHeldReaction } from "./hold.js";
import { heldReaction, sourceDestination, wantsFailureReport } from "./source.js";

const ORGANIZATION = "held-replies";
const RECEIPT = "4f0c2a3e-1111-4222-8333-944455556666";

const github = {
  provider: "github",
  target: { installationId: 1, repository: "acme/api" },
  event: { github: { item: { number: 12 } } },
  reactionSubject: { kind: "item", issueNumber: 12 },
};

async function runDeliveredAs(deliveryId: string) {
  const database = await createTestDatabase({ organizationIds: [ORGANIZATION] });
  const { runId } = await seedRun(database, ORGANIZATION);
  await testDatabaseRuntime(database).query(
    `update provider_event_receipts set delivery_id = $1
      where id = (select provider_event_receipt_id from trigger_runs where id = $2)`,
    [deliveryId, runId],
  );
  const run = await database.findTriggerRunForOrganization(ORGANIZATION, runId);
  assert.ok(run?.outcome === "accepted");
  return { database, run: { ...run, triggerContext: github } };
}

describe("held replies", () => {
  it.each([
    { deliveryId: `${testDeliveryPrefix(RECEIPT, true)}one`, holds: true },
    { deliveryId: `${testDeliveryPrefix(RECEIPT, false)}one`, holds: false },
    { deliveryId: randomUUID(), holds: false },
  ])("holds replies for $deliveryId: $holds", async ({ deliveryId, holds }) => {
    const { database, run } = await runDeliveredAs(deliveryId);
    assert.equal(await database.heldReplies.holds(ORGANIZATION, run.id), holds);
  });

  it("records a reaction once, however often its hook is retried", async () => {
    const { database, run } = await runDeliveredAs(`${testDeliveryPrefix(RECEIPT, true)}one`);
    await recordHeldReaction(database, run, "failed", "workflow_failed");
    await recordHeldReaction(database, run, "failed", "workflow_failed");

    const held = await database.heldReplies.list(ORGANIZATION, run.id);
    assert.deepEqual(
      held.map(({ kind, destination, body }) => ({ kind, destination, body })),
      [{ kind: "reaction", destination: "acme/api#12", body: "👎 reaction (workflow_failed)" }],
    );
  });

  it("keeps nothing for a run whose content has expired", async () => {
    const { database, run } = await runDeliveredAs(`${testDeliveryPrefix(RECEIPT, true)}one`);
    await testDatabaseRuntime(database).query(
      `update trigger_runs set payload_expiry_state = 'expired', payload_expired_at = now(),
         payload_summary = '{}' where id = $1`,
      [run.id],
    );
    await recordHeldReaction(database, run, "succeeded");
    assert.deepEqual(await database.heldReplies.list(ORGANIZATION, run.id), []);
  });

  it("names the test a delivery is", () => {
    assert.deepEqual(testOf(`test:${RECEIPT}:digest`), { receiptId: RECEIPT, held: true });
    assert.deepEqual(testOf(`test-live:${RECEIPT}:digest`), { receiptId: RECEIPT, held: false });
    assert.equal(testOf(`rerun:${RECEIPT}:digest`), undefined);
  });

  it("describes only what the source would have been sent", () => {
    assert.equal(heldReaction(github, "started"), null);
    assert.equal(heldReaction({ ...github, reactionSubject: null }, "accepted"), null);
    assert.equal(heldReaction({ provider: "linear" }, "succeeded"), null);
    assert.equal(heldReaction({ provider: "slack" }, "started"), "⏳ reaction");
    assert.equal(sourceDestination({ provider: "slack", channelId: "C1" }), "Slack channel C1");
    assert.equal(wantsFailureReport(github), false);
    assert.equal(wantsFailureReport({ ...github, reportOnFailure: true }), true);
  });
});
