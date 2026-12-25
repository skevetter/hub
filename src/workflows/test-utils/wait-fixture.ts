import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { compiledConfigurationHash, type CompiledHubConfig } from "../../config/compiler.js";
import { createTestDatabase } from "../../db/test-utils/embedded.js";
import type { Database, DurableProviderEvent, TriggerRunRecord } from "../../db/types.js";
import { UNLIMITED_TEMPLATE } from "../../entitlements/catalog.js";
import { EntitlementsService } from "../../entitlements/service.js";
import { compileTriggerDocument } from "../../triggers/configuration/index.js";
import type { AcceptedTriggerProviderMatch, TriggerProvider } from "../../triggers/index.js";
import { parseInvocation } from "../../triggers/invocation.js";

const MANUAL_EVENT = {
  manual: { actor: "alice", input: "ship it", trigger: "notify", delivery_id: "d-1" },
};

export function stepsDocument(steps: string): string {
  return `
name: notify
on:
  manual.run:
    filters:
      from_users: [alice]
target:
  daemon: devbox
  cwd: /workspace/webapp
steps:
${steps}`;
}

export interface Fixture {
  database: Database;
  entitlements: EntitlementsService;
  configuration: CompiledHubConfig;
  provider: TriggerProvider;
  trigger: DurableProviderEvent;
  receiptId: string;
}

export async function fixture(
  document: string,
  startedByUserId?: string,
  daemonId = "daemon-1",
): Promise<Fixture> {
  const database = await createTestDatabase({ organizationIds: ["org-1"] });
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });
  await entitlements.stamp("org-1", UNLIMITED_TEMPLATE, { source: "provisioning", planId: null });
  const project = await database.createProject({
    organizationId: "org-1",
    name: "Scripts",
    slug: randomUUID(),
    createdByUserId: "user-1",
  });
  const compiled = compileTriggerDocument(document);
  if (compiled.environment.kind !== "daemon") throw new Error("expected a daemon target");
  const configuration: CompiledHubConfig = {
    environments: [{ ...compiled.environment, daemonId }],
    triggers: compiled.events,
  };
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "test" },
    normalizedConfiguration: configuration,
    contentHash: compiledConfigurationHash(configuration),
    createdByUserId: "user-1",
  });
  await database.activateProjectConfigurationRevision(project.id, revision.id, []);
  const receipt = await manualReceipt(database, project.id, startedByUserId);
  const provider = manualProvider(configuration, revision.id);
  return {
    database,
    entitlements,
    configuration,
    provider,
    receiptId: receipt.event.providerEventReceiptId,
    trigger: {
      providerEventReceiptId: receipt.event.providerEventReceiptId,
      organizationId: "org-1",
      projectId: project.id,
      configurationRevisionId: revision.id,
      source: "manual.run",
      deliveryId: receipt.event.deliveryId,
      payload: {},
      receivedAt: new Date(),
      connectionId: null,
      resourceId: null,
    },
  };
}

export async function run(context: Fixture): Promise<TriggerRunRecord> {
  const [found] = await context.database.findTriggerRunsByProviderEventReceiptId(context.receiptId);
  assert.ok(found);
  return found;
}

export async function stepsOf(context: Fixture) {
  return context.database.listWorkflowStepRunsForTriggerRun((await run(context)).id);
}

async function manualReceipt(database: Database, projectId: string, startedByUserId?: string) {
  const receipt = await database.persistManualEvent({
    organizationId: "org-1",
    projectId,
    deliveryId: randomUUID(),
    source: "manual.run",
    ...(startedByUserId === undefined ? {} : { startedByUserId }),
    payload: {},
    receivedAt: new Date(),
  });
  if (receipt.status !== "accepted") throw new Error("receipt was not accepted");
  return receipt;
}

function manualProvider(configuration: CompiledHubConfig, revisionId: string) {
  const provider = {
    name: "manual",
    eventNames: ["manual.run"] as const,
    async match(): Promise<readonly AcceptedTriggerProviderMatch[]> {
      const [trigger] = configuration.triggers;
      assert.ok(trigger);
      const invocation = parseInvocation("ship it", trigger.inputs);
      if (invocation.status !== "accepted") throw new Error("invocation rejected");
      return [
        {
          triggerName: trigger.name,
          triggerContext: { provider: "manual", deliveryId: "d-1", event: MANUAL_EVENT },
          outputContext: { provider: "manual", actor: "alice" },
          configurationRevisionId: revisionId,
          hubConfig: configuration,
          conversation: null,
          invocation,
        },
      ];
    },
  } satisfies TriggerProvider;
  return provider;
}
