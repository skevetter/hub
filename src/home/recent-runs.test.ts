import assert from "node:assert/strict";
import { it } from "vitest";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { acceptingAgentValidator } from "../test-utils/agent-validator.js";
import { enrollTestDaemon, TEST_DAEMON_SLUG } from "../test-utils/project-configuration.js";
import { OrganizationTriggerStore } from "../triggers/store.js";

const organizationId = "fixture";
const userId = "user";
const now = new Date("2026-11-22T10:00:00Z");

// Runs that share a time are listed by id, so these sort the way their names do.
const RUN_IDS = {
  a: "00000000-0000-4000-8000-00000000000a",
  before: "00000000-0000-4000-8000-00000000000b",
  edge: "00000000-0000-4000-8000-00000000000e",
  old: "00000000-0000-4000-8000-00000000000f",
  z: "00000000-0000-4000-8000-0000000000ff",
};

async function runFixture() {
  const db = await createTestDatabase({
    memberships: [
      {
        userId,
        organizationId,
        organizationName: "Acme",
        organizationSlug: "acme",
        membershipId: "membership",
        role: "owner",
      },
    ],
  });
  await enrollTestDaemon(db, organizationId);
  const store = new OrganizationTriggerStore(db, organizationId, acceptingAgentValidator());
  const trigger = await store.save({
    userId,
    yaml: `
name: review
on:
  manual.run: {}
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /repo }
  agent: { provider: codex, model: gpt-5.4, mode: full-access }
  prompt: Review this.
`,
  });
  const projectId = trigger.runtimeProjectId;
  const revision = await db.findActiveProjectConfiguration(projectId);
  assert.ok(revision);
  const configurationRevisionId = revision.id;
  async function addRun(name: keyof typeof RUN_IDS, createdAt: Date) {
    const id = RUN_IDS[name];
    const receipt = await db.persistManualEvent({
      organizationId,
      projectId,
      deliveryId: name,
      source: "manual.run",
      payload: {},
      receivedAt: createdAt,
    });
    assert.equal(receipt.status, "accepted");
    const { run } = await db.createAcceptedTriggerRun({
      id,
      organizationId,
      projectId,
      configurationRevisionId: configurationRevisionId,
      providerEventReceiptId: receipt.event.providerEventReceiptId,
      configuredTriggerName: trigger.name,
      prompt: "Run",
      inputs: {},
      triggerContext: {},
      outputContext: {},
      deadlineAt: new Date(+now + 10000),
      stepIds: ["run"],
      createdAt,
    });
    return run;
  }
  return { db, addRun, triggerId: trigger.id };
}

it("keeps the run order, inclusive cutoff, and current row status", async () => {
  const { db, addRun } = await runFixture();
  const cutoff = new Date(+now - 5000);
  await addRun("a", now);
  await addRun("old", new Date(+cutoff - 1));
  const middle = await addRun("edge", cutoff);
  await addRun("z", now);
  await db.succeedTriggerRun(middle.id);
  assert.deepEqual(
    (await db.listOrganizationRunsSince(organizationId, cutoff, 2)).map(({ id, status }) => [
      id,
      status,
    ]),
    [
      [RUN_IDS.z, "running"],
      [RUN_IDS.a, "running"],
    ],
  );
  assert.deepEqual(
    (await db.listOrganizationRunsSince(organizationId, cutoff, 3)).map(({ id, status }) => [
      id,
      status,
    ]),
    [
      [RUN_IDS.z, "running"],
      [RUN_IDS.a, "running"],
      [RUN_IDS.edge, "succeeded"],
    ],
  );
  assert.deepEqual(await db.listOrganizationRunsSince("another-org", cutoff, 10), []);
});

it("summarizes a trigger's window and its newest run whatever the window", async () => {
  const { db, addRun, triggerId } = await runFixture();
  const cutoff = new Date(+now - 5000);
  await addRun("before", new Date(+cutoff - 1));
  const edge = await addRun("edge", cutoff);
  await db.failWorkflowRun(edge.id, "failed", "agent_interrupted", "run");
  await addRun("z", now);

  assert.deepEqual(await db.summarizeTriggerRuns(organizationId, cutoff), [
    {
      triggerId,
      total: 2,
      failed: 1,
      latest: { id: RUN_IDS.z, status: "running", createdAt: now },
    },
  ]);
  assert.deepEqual(await db.summarizeTriggerRuns(organizationId, new Date(+now + 1)), [
    {
      triggerId,
      total: 0,
      failed: 0,
      latest: { id: RUN_IDS.z, status: "running", createdAt: now },
    },
  ]);
  assert.deepEqual(await db.summarizeTriggerRuns("another-org", cutoff), []);
});
