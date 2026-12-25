import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import type { AgentSessionRecord } from "../agent-sessions/types.js";
import { compiledConfigurationHash, type CompiledHubConfig } from "../config/compiler.js";
import { FakeClock, FakeTerminalDaemon } from "../daemons/test-utils/fake-terminal-daemon.js";
import { createScriptStepRunner } from "../daemons/terminals/script.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { compileTriggerDocument } from "../triggers/configuration/index.js";
import type { AcceptedTriggerProviderMatch, TriggerProvider } from "../triggers/index.js";
import { parseInvocation } from "../triggers/invocation.js";
import { createDurableWorkflowHandler } from "./engine.js";

const FIRST = randomUUID();
const SECOND = randomUUID();

const AGENT_RUN = `
run:
  target: { daemon: [one, two], cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  continuation: { mode: key, key: release }
  prompt: Handle it
  max_runtime: 1h
`;

const SCRIPT_THEN_AGENT = `
target: { daemon: [one, two], cwd: /workspace }
steps:
  - id: build
    script: ./build.sh
  - id: review
    agent: { provider: codex, mode: full-access }
    prompt: Review the build
    max_runtime: 1h
`;

/** A trigger listing two daemons, run by the engine against whichever the test connects. */
async function fixture(body: string, connected: Set<string>) {
  const document = `name: choose\non:\n  manual.run:\n    filters:\n      from_users: [alice]\n${body}`;
  const database = await createTestDatabase({ organizationIds: ["org-1"] });
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });
  await entitlements.stamp("org-1", UNLIMITED_TEMPLATE, { source: "provisioning", planId: null });
  const project = await database.createProject({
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
        daemons: [
          { name: "one", daemonId: FIRST },
          { name: "two", daemonId: SECOND },
        ],
      },
    ],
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
  const provider = {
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

  const terminal = new FakeTerminalDaemon();
  const clock = new FakeClock();
  clock.at(250, () => terminal.exit(0));
  const scriptDaemons: string[] = [];
  const intents: LaunchMachineIntent[] = [];
  let now = new Date();
  const { handler, engine } = createDurableWorkflowHandler({
    database,
    entitlements,
    providers: [provider],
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
  });

  const start = async () => {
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
  };
  return {
    database,
    project,
    engine,
    intents,
    scriptDaemons,
    start,
    advance: (milliseconds: number) => {
      now = new Date(now.getTime() + milliseconds);
    },
  };
}

const placements = (intents: readonly LaunchMachineIntent[]) =>
  intents.map(({ environment }) => [environment.authoredSlug, environment.daemonId]);

describe("a trigger that lists several daemons", () => {
  it("runs on the first while it is available", async () => {
    const context = await fixture(AGENT_RUN, new Set([FIRST, SECOND]));
    await context.start();
    await context.engine.processAvailable();
    assert.deepEqual(placements(context.intents), [["one", FIRST]]);
    await context.engine.stop();
  });

  it("runs on the second when the first is away", async () => {
    const context = await fixture(AGENT_RUN, new Set([SECOND]));
    await context.start();
    await context.engine.processAvailable();
    assert.deepEqual(placements(context.intents), [["two", SECOND]]);
    await context.engine.stop();
  });

  it("waits with none available, then starts on whichever connects, within one retry", async () => {
    const connected = new Set<string>();
    const context = await fixture(AGENT_RUN, connected);
    await context.start();
    await context.engine.processAvailable();
    assert.deepEqual(context.intents, []);

    connected.add(SECOND);
    context.advance(31_000);
    await context.engine.processAvailable();

    assert.deepEqual(placements(context.intents), [["two", SECOND]]);
    await context.engine.stop();
  });

  it("keeps a conversation on its daemon, waiting for it although another is up", async () => {
    const connected = new Set([SECOND]);
    const context = await fixture(AGENT_RUN, connected);
    const session: AgentSessionRecord = {
      id: randomUUID(),
      organizationId: "org-1",
      projectId: context.project.id,
      continuationKey: "custom:release",
      daemonId: FIRST,
      agentId: "agent-1",
      workspaceId: "workspace-1",
      compatibility: "earlier",
      capabilityTokenHash: "hash",
      tools: [],
      creationOptions: { provider: "codex", cwd: "/workspace", env: {} },
    };
    await context.database.saveAgentSession(session);
    await context.start();
    await context.engine.processAvailable();
    assert.deepEqual(context.intents, []);

    connected.add(FIRST);
    context.advance(31_000);
    await context.engine.processAvailable();

    assert.deepEqual(placements(context.intents), [["one", FIRST]]);
    await context.engine.stop();
  });

  it("does not wait for the daemon of a conversation whose agent is about to be replaced", async () => {
    const connected = new Set([FIRST, SECOND]);
    const context = await fixture(AGENT_RUN, connected);
    await context.start();
    await context.engine.processAvailable();
    const [earlier] = context.intents;
    assert.ok(earlier?.workflowStepRunId);
    const execution = await context.database.findAgentExecutionByWorkflowStepRunId(
      earlier.workflowStepRunId,
    );
    assert.ok(execution);
    const session: AgentSessionRecord = {
      id: randomUUID(),
      organizationId: "org-1",
      projectId: context.project.id,
      continuationKey: "custom:release",
      daemonId: FIRST,
      agentId: "agent-1",
      workspaceId: "workspace-1",
      compatibility: "earlier",
      capabilityTokenHash: "hash",
      tools: [],
      creationOptions: { provider: "codex", cwd: "/workspace", env: {} },
    };
    await context.database.saveAgentSession(session);
    // The earlier turn finished on a credential that has expired, so dispatch starts a new agent.
    await testDatabaseRuntime(context.database).query(
      `update agent_executions
       set agent_session_id = $2, status = 'succeeded', completed_at = now(),
           used_temporary_credentials = true
       where id = $1`,
      [execution.id, session.id],
    );
    await context.database.completeWorkflowStep(execution.id, "succeeded", {});
    await context.engine.processAvailable();

    connected.delete(FIRST);
    context.advance(1_000);
    await context.start();
    await context.engine.processAvailable();

    assert.deepEqual(placements(context.intents), [
      ["one", FIRST],
      ["two", SECOND],
    ]);
    await context.engine.stop();
  });

  it("keeps a run's later agent on the daemon its script ran on", async () => {
    const connected = new Set([SECOND]);
    const context = await fixture(SCRIPT_THEN_AGENT, connected);
    await context.start();
    await context.engine.processAvailable();
    // The first daemon is back before the next step, which still follows the script.
    connected.add(FIRST);
    for (let attempt = 0; attempt < 400 && context.intents.length === 0; attempt += 1) {
      await context.engine.processAvailable();
      context.advance(1_000);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }

    assert.deepEqual([...new Set(context.scriptDaemons)], [SECOND]);
    assert.deepEqual(placements(context.intents), [["two", SECOND]]);
    await context.engine.stop();
  });
});
