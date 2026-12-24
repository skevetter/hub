import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import type { Database } from "../types.js";

/**
 * A project, an active configuration revision and a running trigger run, for tests whose rows hang
 * off a run and do not care how it came to exist.
 */
export async function seedRun(database: Database, organizationId: string) {
  const project = await database.createProject({
    organizationId,
    name: "Seeded",
    slug: `seeded-${randomUUID()}`,
    createdByUserId: null,
  });
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "test" },
    normalizedConfiguration: { environments: [], triggers: [] },
    contentHash: "seeded",
  });
  await database.activateProjectConfigurationRevision(project.id, revision.id, []);
  const receipt = await database.persistManualEvent({
    organizationId,
    projectId: project.id,
    deliveryId: randomUUID(),
    source: "manual.run",
    payload: {},
    receivedAt: new Date(),
  });
  assert.equal(receipt.status, "accepted");
  const { run } = await database.createAcceptedTriggerRun({
    organizationId,
    projectId: project.id,
    configurationRevisionId: revision.id,
    providerEventReceiptId: receipt.event.providerEventReceiptId,
    configuredTriggerName: "seeded",
    prompt: "",
    inputs: {},
    triggerContext: {},
    outputContext: {},
    deadlineAt: new Date(Date.now() + 3_600_000),
    stepIds: ["work"],
  });
  return { projectId: project.id, revisionId: revision.id, runId: run.id };
}
