import { PERMISSION_WAIT_MS } from "../daemons/permission-wait.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { compiledConfigurationHash, type CompiledHubConfig } from "../config/compiler.js";
import type { AgentConnection, AgentEvent } from "../daemons/agents/index.js";
import {
  createDaemonDispatchLifecycle,
  type DaemonDispatchLifecycle,
} from "../daemons/lifecycle.js";
import { ManualClock } from "../daemons/test-utils/turn-end-fixture.js";
import type { UsageReading } from "../daemons/usage-meter.js";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { manualReceipt } from "../db/test-utils/seed-run.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { deriveAgentExecutionCompletionToken } from "../agent-executions/completion-token.js";
import { OutputExecutorRegistry } from "../execution-capabilities/outputs.js";
import { enrollTestDaemon, TEST_DAEMON_ID } from "../test-utils/project-configuration.js";
import { compileTriggerDocument } from "../triggers/configuration/index.js";
import type { AcceptedTriggerProviderMatch, TriggerProvider } from "../triggers/index.js";
import { createDurableWorkflowHandler } from "../workflows/engine.js";

const ORGANIZATION = "org-1";
const SECRET = "test-secret";
const MINUTE = 60_000;

function document(limits: string, autoArchive: boolean): string {
  const step = (id: string) => `
  - id: ${id}
    agent: { provider: claude }
    prompt: Do the ${id}
    auto_archive: ${autoArchive}
    max_runtime: 5m
    idle_timeout: 5m`;
  return `
name: deploy
on:
  manual.run:
    filters:
      from_users: [alice]
${limits}
max_runtime: 24h
target:
  daemon: devbox
  cwd: /workspace/webapp
steps:${step("plan")}${step("apply")}
`;
}

/** A daemon whose agents say nothing until the test makes them. */
function fakeDaemon() {
  const created: string[] = [];
  const sent = new Set<string>();
  const events = new Map<string, Set<(event: AgentEvent) => void>>();
  const usage = new Map<string, Set<(reading: UsageReading) => void>>();
  const listen = <Listener>(
    all: Map<string, Set<Listener>>,
    agentId: string,
    listener: Listener,
  ) => {
    const listeners = all.get(agentId) ?? new Set();
    all.set(agentId, listeners.add(listener));
    return () => void listeners.delete(listener);
  };
  const agent = (id: string) => ({
    id,
    workspaceId: "workspace",
    status: "running" as const,
    pendingPermissions: [],
  });
  const agents: AgentConnection = {
    create: async () => {
      const id = `agent-${created.length + 1}`;
      created.push(id);
      return agent(id);
    },
    get: async (agentId) => agent(agentId),
    restore: async () => true,
    control: async () => {},
    watch: async (agentId, listener) => listen(events, agentId, listener),
    watchUsage: (agentId, listener) => listen(usage, agentId, listener),
    send: async (agentId) => void sent.add(agentId),
  };
  return {
    agents,
    created,
    sent,
    requestPermission(agentId: string) {
      for (const listener of events.get(agentId) ?? []) {
        listener({
          type: "agent_stream",
          agentId,
          timestamp: new Date().toISOString(),
          event: {
            type: "permission_requested",
            provider: "claude",
            request: { id: "permission-1", name: "Bash", input: {} },
          },
        });
      }
    },
    startTurn(agentId: string) {
      for (const listener of usage.get(agentId) ?? []) listener({ kind: "turn_started" });
    },
    /** The turn ends and reports what it cost, as Claude does after its finish call. */
    endTurn(agentId: string, totalCostUsd: number) {
      for (const listener of usage.get(agentId) ?? []) {
        listener({ kind: "turn_ended", provider: "claude", usage: { totalCostUsd } });
      }
    },
  };
}

async function fixture(limits: string, { autoArchive = false } = {}) {
  const database = await createTestDatabase({ organizationIds: [ORGANIZATION] });
  await enrollTestDaemon(database, ORGANIZATION);
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });
  await entitlements.stamp(ORGANIZATION, UNLIMITED_TEMPLATE, {
    source: "provisioning",
    planId: null,
  });
  const project = await database.createProject({
    organizationId: ORGANIZATION,
    name: "Limited",
    slug: randomUUID(),
    createdByUserId: "user-1",
  });
  const compiled = compileTriggerDocument(document(limits, autoArchive));
  if (compiled.environment.kind !== "daemon") throw new Error("expected a daemon target");
  const configuration: CompiledHubConfig = {
    environments: [{ ...compiled.environment, daemonId: TEST_DAEMON_ID }],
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
  const clock = new ManualClock();
  const daemon = fakeDaemon();
  const lifecycle: DaemonDispatchLifecycle = createDaemonDispatchLifecycle({
    database,
    executionCapabilities: new OutputExecutorRegistry(),
    connectionForDaemon: () => ({
      agents: daemon.agents,
      history: {
        timeline: async () => {
          throw new Error("timeline unavailable");
        },
      },
      getProviderSnapshot: async () => {
        throw new Error("not used");
      },
      refreshProviderSnapshot: async () => {},
      validateAgentConfiguration: async () => ({ valid: true }),
    }),
    publicBaseUrl: "https://hub.test",
    completionTokenSecret: SECRET,
    test: { deadlineClock: clock },
  });
  const provider = {
    name: "manual",
    eventNames: ["manual.run"] as const,
    async match(): Promise<readonly AcceptedTriggerProviderMatch[]> {
      const [trigger] = configuration.triggers;
      assert.ok(trigger);
      return [
        {
          triggerName: trigger.name,
          triggerContext: {
            provider: "manual",
            deliveryId: randomUUID(),
            event: { manual: { actor: "alice" } },
          },
          outputContext: { provider: "manual", actor: "alice" },
          configurationRevisionId: revision.id,
          hubConfig: configuration,
          conversation: null,
          invocation: { status: "accepted", prompt: "go", inputs: {} },
        },
      ];
    },
  } satisfies TriggerProvider;
  const { handler, engine } = createDurableWorkflowHandler({
    database,
    entitlements,
    providers: [provider],
    dispatchLaunchMachineIntent: (intent) => lifecycle.handoffLaunchMachineIntent(intent),
    now: () => new Date(clock.now()),
  });

  const deliver = async () => {
    const receiptId = await manualReceipt(database, ORGANIZATION, project.id);
    await handler({
      providerEventReceiptId: receiptId,
      organizationId: ORGANIZATION,
      projectId: project.id,
      configurationRevisionId: revision.id,
      source: "manual.run",
      deliveryId: receiptId,
      payload: {},
      receivedAt: new Date(clock.now()),
      connectionId: null,
      resourceId: null,
    });
    const [run] = await database.findTriggerRunsByProviderEventReceiptId(receiptId);
    assert.ok(run);
    return run.id;
  };
  const find = async (runId: string) => {
    const run = await database.findTriggerRunById(runId);
    assert.ok(run?.outcome === "accepted");
    return run;
  };
  const outcome = async (runId: string) => (await database.findTriggerRunById(runId))?.outcome;
  const usage = (runCostUsd?: number) =>
    database.limits.usage({ projectId: project.id, runNames: ["deploy"] }, new Date(0), runCostUsd);
  const tick = async (ms = 10_000) => {
    await clock.advance(ms);
    await engine.processAvailable();
  };
  /** Drives Hub until the run's step has an agent, and names both. */
  const started = async (runId: string, ordinal: number, agent = ordinal) => {
    for (let attempt = 0; attempt < 50; attempt++) {
      await tick(1_000);
      const steps = await database.listWorkflowStepRunsForTriggerRun(runId);
      const executionId = steps[ordinal]?.agentExecutionId;
      const agentId = daemon.created[agent];
      if (executionId != null && agentId !== undefined && daemon.sent.has(agentId)) {
        daemon.startTurn(agentId);
        return { executionId, agentId };
      }
    }
    throw new Error(`step ${ordinal} did not start`);
  };
  const finish = (executionId: string) =>
    lifecycle.completeAgentExecutionFromCallback(
      { executionId, token: deriveAgentExecutionCompletionToken(SECRET, executionId) },
      { deferHubAction: true },
    );
  const usageWritten = async (executionId: string, costUsd: number) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const execution = await database.findAgentExecutionById(executionId);
      if (execution?.usage?.costUsd === costUsd) return;
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error("the cost was not written");
  };
  const pause = () =>
    database.limits.openPause({ projectId: project.id, scope: "deploy", revisionId: revision.id });
  const settle = async (check: () => Promise<boolean>) => {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await check()) return;
      await tick(1_000);
    }
  };
  const stop = async () => {
    await engine.stop();
    await lifecycle.stop();
  };
  return {
    daemon,
    deliver,
    find,
    outcome,
    usage,
    tick,
    started,
    finish,
    usageWritten,
    pause,
    settle,
    stop,
    clock,
  };
}

describe("run_cost_usd with agent steps", () => {
  for (const autoArchive of [false, true]) {
    it(`counts a cost reported after the step settled, auto_archive ${autoArchive}`, async () => {
      const context = await fixture("limits:\n  run_cost_usd: 0.3", { autoArchive });
      const runId = await context.deliver();
      const plan = await context.started(runId, 0);
      await context.finish(plan.executionId);
      await context.tick(1_000);
      await context.tick(1_000);
      assert.equal(context.daemon.created.length, 1, "apply waits for the plan step's cost");

      context.daemon.endTurn(plan.agentId, 0.39);
      await context.usageWritten(plan.executionId, 0.39);
      await context.settle(async () => (await context.find(runId)).status !== "running");

      assert.equal((await context.find(runId)).failureReason, "run_cost_limit");
      assert.equal(context.daemon.created.length, 1);
      await context.stop();
    });
  }

  it("goes on once a cost under the limit is reported", async () => {
    const context = await fixture("limits:\n  run_cost_usd: 1");
    const runId = await context.deliver();
    const plan = await context.started(runId, 0);
    await context.finish(plan.executionId);
    context.daemon.endTurn(plan.agentId, 0.39);
    await context.usageWritten(plan.executionId, 0.39);
    await context.started(runId, 1);
    await context.stop();
  });

  it("goes on when no cost is ever reported", async () => {
    const context = await fixture("limits:\n  run_cost_usd: 1");
    const runId = await context.deliver();
    const plan = await context.started(runId, 0);
    await context.finish(plan.executionId);
    await context.tick(3 * MINUTE);
    await context.started(runId, 1);
    await context.stop();
  });
});

describe("consecutive_failures with agent steps", () => {
  it("pauses as soon as the second run times out, with no further event", async () => {
    const context = await fixture("limits:\n  consecutive_failures: 2");
    for (const count of [1, 2]) {
      const runId = await context.deliver();
      for (let attempt = 0; attempt < 50 && context.daemon.created.length < count; attempt++) {
        await context.tick(1_000);
      }
      await context.clock.advance(6 * MINUTE);
      await context.settle(async () => (await context.find(runId)).status !== "running");
      assert.equal((await context.find(runId)).status, "timed_out");
    }
    await context.settle(async () => (await context.pause()) !== undefined);

    assert.equal((await context.pause())?.failures, 2);
    await context.stop();
  });
});

describe("daily_cost_usd with runs stopped on a permission request", () => {
  /** A run whose agent asks for permission nobody gives, so no cost is ever reported for it. */
  async function stopped(context: Awaited<ReturnType<typeof fixture>>, ordinal: number) {
    const runId = await context.deliver();
    const plan = await context.started(runId, 0, ordinal);
    context.daemon.requestPermission(plan.agentId);
    await context.tick(PERMISSION_WAIT_MS);
    await context.settle(async () => (await context.find(runId)).status !== "running");
    const run = await context.find(runId);
    assert.match(run.failureReason ?? "", /^permission required/);
  }

  it("counts each as run_cost_usd, and names it an estimate", async () => {
    const context = await fixture("limits:\n  daily_cost_usd: 1\n  run_cost_usd: 0.6");
    await stopped(context, 0);
    await stopped(context, 1);

    const usage = await context.usage(0.6);
    assert.equal(usage.costUsd, 0);
    assert.equal(usage.estimatedUsd, 1.2);
    assert.equal(usage.estimatedRuns, 2);
    assert.equal(await context.outcome(await context.deliver()), "rejected");
    await context.stop();
  });

  it("without run_cost_usd, counts it as the costliest run which reported one", async () => {
    const context = await fixture("limits:\n  daily_cost_usd: 1");
    await stopped(context, 0);
    assert.deepEqual(
      [(await context.usage()).estimatedUsd, (await context.usage()).runsWithoutCost],
      [0, 1],
    );

    const runId = await context.deliver();
    const plan = await context.started(runId, 0, 1);
    await context.finish(plan.executionId);
    context.daemon.endTurn(plan.agentId, 0.7);
    await context.usageWritten(plan.executionId, 0.7);

    assert.equal((await context.usage()).estimatedUsd, 0.7);
    assert.equal(await context.outcome(await context.deliver()), "rejected");
    await context.stop();
  });
});
