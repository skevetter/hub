import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import type { Database } from "../types.js";
import { testDatabaseRuntime } from "./embedded.js";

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
  const { run } = await database.createAcceptedTriggerRun({
    organizationId,
    projectId: project.id,
    configurationRevisionId: revision.id,
    providerEventReceiptId: await manualReceipt(database, organizationId, project.id),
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

/** A project and configuration revision, for execution rows that hang off no run. */
export async function seedProject(database: Database, organizationId: string) {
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
  return { projectId: project.id, configurationRevisionId: revision.id };
}

/** The receipt an accepted run needs; the project's configuration has to be active. */
export async function manualReceipt(
  database: Database,
  organizationId: string,
  projectId: string,
): Promise<string> {
  const receipt = await database.persistManualEvent({
    organizationId,
    projectId,
    deliveryId: randomUUID(),
    source: "manual.run",
    payload: {},
    receivedAt: new Date(),
  });
  assert.equal(receipt.status, "accepted");
  return receipt.event.providerEventReceiptId;
}

/** A provider receipt under a chosen id, for tests that write what hangs off it directly. */
export async function insertReceipt(
  database: Database,
  receipt: { id: string; organizationId: string; provider: "discord" | "slack" | "github" },
): Promise<void> {
  await testDatabaseRuntime(database).query(
    `insert into provider_event_receipts (id, organization_id, provider, delivery_id, source, payload)
     values ($1, $2, $3, $4, $3, '{}')`,
    [receipt.id, receipt.organizationId, receipt.provider, randomUUID()],
  );
}
