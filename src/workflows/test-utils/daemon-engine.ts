import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { compiledConfigurationHash, type CompiledHubConfig } from "../../config/compiler.js";
import { FakeClock, FakeTerminalDaemon } from "../../daemons/test-utils/fake-terminal-daemon.js";
import { createScriptStepRunner } from "../../daemons/terminals/script.js";
import type { LaunchMachineIntent } from "../../dispatcher/launch-machine-intent.js";
import { createTestDatabase, testDatabaseRuntime } from "../../db/test-utils/embedded.js";
import { UNLIMITED_TEMPLATE } from "../../entitlements/catalog.js";
import { EntitlementsService } from "../../entitlements/service.js";
import { compileTriggerDocument } from "../../triggers/configuration/index.js";
import type { AcceptedTriggerProviderMatch, TriggerProvider } from "../../triggers/index.js";
import { parseInvocation } from "../../triggers/invocation.js";
import { createDurableWorkflowHandler } from "../engine.js";

export const FIRST = randomUUID();
export const SECOND = randomUUID();

async function seedProject(body: string, listed: boolean) {
  const document = `name: choose\non:\n  manual.run:\n    filters:\n      from_users: [alice]\n${body}`;
  const database = await createTestDatabase({ organizationIds: ["org-1"] });
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });
  await entitlements.stamp("org-1", UNLIMITED_TEMPLATE, { source: "provisioning", planId: null });
  const created = await database.createProject({
    organizationId: "org-1",
    name: "Choose",
    slug: randomUUID(),
    createdByUserId: "user-1",
  });
  const compiled = compileTriggerDocument(document);
  if (compiled.environment.kind !== "daemon") throw new Error("expected a daemon target");
  const configuration: CompiledHubConfig = {
    environments: [
      {
        ...compiled.environment,
        daemonId: FIRST,
        ...(listed
          ? {
              daemons: [
                { name: "one", daemonId: FIRST },
                { name: "two", daemonId: SECOND },
              ],
            }
          : {}),
      },
    ],
    triggers: compiled.events,
  };
  const revision = await database.insertProjectConfigurationRevision({
    projectId: created.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "test" },
    normalizedConfiguration: configuration,
    contentHash: compiledConfigurationHash(configuration),
    createdByUserId: "user-1",
  });
  await database.activateProjectConfigurationRevision(created.id, revision.id, []);
  await enrollDaemons(database);
  return { database, entitlements, project: created, revision, configuration };
}

type Seeded = Awaited<ReturnType<typeof seedProject>>;

function manualProvider({ configuration, revision }: Seeded) {
  return {
    name: "manual",
    eventNames: ["manual.run"] as const,
    async match(): Promise<readonly AcceptedTriggerProviderMatch[]> {
      const [trigger] = configuration.triggers;
      assert.ok(trigger);
      const invocation = parseInvocation("go", trigger.inputs);
      if (invocation.status !== "accepted") throw new Error("invocation rejected");
      return [
        {
          triggerName: trigger.name,
          triggerContext: { provider: "manual", deliveryId: "d-1", event: {} },
          outputContext: { provider: "manual", actor: "alice" },
          configurationRevisionId: revision.id,
          hubConfig: configuration,
          conversation: null,
          invocation,
        },
      ];
    },
  } satisfies TriggerProvider;
}

type Handler = ReturnType<typeof createDurableWorkflowHandler>["handler"];

async function startRun({ database, project, revision }: Seeded, handler: Handler, now: Date) {
  const receipt = await database.persistManualEvent({
    organizationId: "org-1",
    projectId: project.id,
    deliveryId: randomUUID(),
    source: "manual.run",
    payload: {},
    receivedAt: now,
  });
  if (receipt.status !== "accepted") throw new Error("receipt was not accepted");
  await handler({
    providerEventReceiptId: receipt.event.providerEventReceiptId,
    organizationId: "org-1",
    projectId: project.id,
    configurationRevisionId: revision.id,
    source: "manual.run",
    deliveryId: receipt.event.deliveryId,
    payload: {},
    receivedAt: now,
    connectionId: null,
    resourceId: null,
  });
}

/** A trigger listing two daemons, run by the engine against whichever the test connects. */
export async function daemonEngine(
  body: string,
  connected: Set<string>,
  { listed = true }: { listed?: boolean } = {},
) {
  const seeded = await seedProject(body, listed);
  const { database, entitlements, project } = seeded;
  const terminal = new FakeTerminalDaemon();
  const clock = new FakeClock();
  clock.at(250, () => terminal.exit(0));
  const scriptDaemons: string[] = [];
  const intents: LaunchMachineIntent[] = [];
  let now = new Date();
  const engineOptions: Parameters<typeof createDurableWorkflowHandler>[0] = {
    database,
    entitlements,
    providers: [manualProvider(seeded)],
    now: () => now,
    dispatchableDaemonIds: () => [...connected],
    scriptRunner: createScriptStepRunner(
      (daemonId) => {
        scriptDaemons.push(daemonId);
        return { terminals: terminal.client };
      },
      clock,
      { sleep: async () => undefined, random: () => 0 },
    ),
    dispatchLaunchMachineIntent: async (intent) => {
      intents.push(intent);
      const execution = await database.findAgentExecutionByWorkflowStepRunId(
        intent.workflowStepRunId ?? "",
      );
      if (execution === undefined) throw new Error("workflow execution was not persisted");
      return { execution };
    },
  };
  const { handler, engine } = createDurableWorkflowHandler(engineOptions);
  const start = () => startRun(seeded, handler, now);
  /** A second engine over the same database, as a restarted Hub has. */
  const another = () => createDurableWorkflowHandler(engineOptions).engine;
  const restart = async () => {
    await engine.stop();
    return another();
  };
  return {
    database,
    entitlements,
    project,
    engine,
    another,
    restart,
    intents,
    scriptDaemons,
    start,
    advance: (milliseconds: number) => {
      now = new Date(now.getTime() + milliseconds);
    },
  };
}

async function enrollDaemons(database: Awaited<ReturnType<typeof createTestDatabase>>) {
  const runtime = testDatabaseRuntime(database);
  for (const [slug, daemonId] of [
    ["one", FIRST],
    ["two", SECOND],
  ] as const) {
    const machineId = randomUUID();
    await runtime.query(
      `insert into machines (id, org_id, source, status)
       values ($1, 'org-1', jsonb_build_object('kind', 'daemon', 'daemonId', $2::text), 'alive')`,
      [machineId, daemonId],
    );
    await runtime.query(
      `insert into daemons
         (id, idempotency_key, enrollment_verifier, slug, machine_id, organization_id, server_id,
          daemon_public_key, credential_verifier, scopes, status, presence)
       values ($1::uuid, $1::text, 'test', $2, $3, 'org-1', 'test', 'test', 'test',
               '["hub.execute"]'::jsonb, 'active', 'connected')`,
      [daemonId, slug, machineId],
    );
  }
}
