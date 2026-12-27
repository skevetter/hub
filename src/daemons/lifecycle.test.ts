import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { deriveAgentExecutionCompletionToken } from "../agent-executions/completion-token.js";
import { AgentSessions } from "../agent-sessions/index.js";
import { DaemonResponseLostError } from "./protocol.js";
import type { AgentConnection } from "./agents/index.js";
import assert from "node:assert/strict";
import { z } from "zod";
import { describe, it, vi } from "vitest";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { agentLaunchIntent } from "../test-utils/launch-intent.js";
import { manualReceipt, seedProject, seedRun } from "../db/test-utils/seed-run.js";
import type { DaemonEvent, DaemonConnection } from "./protocol.js";
import {
  createDaemonDispatchLifecycle,
  DaemonDispatchFailure,
  durableExecutionId,
  executionWorkspaceTitle,
  type DaemonDispatchLifecycle,
  type DaemonDispatchLifecycleOptions,
  type ExecutionDeadlineClock,
} from "./lifecycle.js";
import { createDurableWorkflowHandler } from "../workflows/engine.js";
import type { TriggerProvider } from "../triggers/index.js";
import { unlimitedEntitlementsFor } from "../entitlements/test-utils.js";
import type { Database, DaemonRecord } from "../db/types.js";
import { createLogger, serializeError } from "../logger.js";
import { MAX_EXPLICIT_AGENT_TITLE_CHARS } from "@getpaseo/protocol/agent-title-limits";
import { assertOneFailure, FailureLogStream } from "../test-utils/failure-logs.js";
import { enrollTestDaemon, TEST_DAEMON_ID } from "../test-utils/project-configuration.js";
import {
  GITHUB_BILLING_DENIAL,
  githubBillingTriggerContext,
} from "../test-utils/github-billing-notice.js";
import { createGitHubTriggerProvider } from "../triggers/github/provider.js";
import type { GitHubCommentClient } from "../triggers/github/reply.js";
import { IDLE_TIMEOUT_MS, turnEndFixture } from "./test-utils/turn-end-fixture.js";

const SESSION_ID = "0b8e5f27-3d9a-4a61-9c1e-7f4a2b6d8e05";
const DAEMON_ID = "7d0f3c2a-9a51-4c8e-8f2d-1b6a4f0e9c31";
const AGENT_ID = "agent-ack-test";
const EXECUTION_ID = "00000000-0000-4000-8000-000000000001";
const PEER_ID = "00000000-0000-4000-8000-000000000002";
const ACKNOWLEDGED_AT = new Date("2026-01-01T00:00:01.000Z");

describe("model calls", () => {
  const raw = "synthetic private daemon explanation";
  const turnFailed = { error: raw, code: "authentication_failed" };
  const agentError = { error: "credit balance: synthetic private state" };

  it.each([
    { source: "turn", reason: "model_authentication_failed", turnFailed },
    { source: "state", reason: "model_billing_failed", agentError },
    { source: "both", reason: "model_authentication_failed", turnFailed, agentError },
    {
      source: "unknown",
      reason: "agent_interrupted",
      turnFailed: { error: raw, code: "opaque" },
      agentError: { error: raw },
    },
  ])(
    "uses $source diagnostics without exposing them in step output",
    async ({ source: _source, reason, ...modelCall }) => {
      const database = await createTestDatabase();
      const fixture = await turnEndFixture({
        database,
        organizationId: "org-model-error",
        workflow: true,
      });
      try {
        const { execution, step } = await fixture.dispatch();
        assert.ok(step);
        await fixture.deliver(fixture.events.text(raw));
        if (modelCall.turnFailed !== undefined)
          await fixture.deliver(
            fixture.stream({ type: "turn_failed", provider: "claude", ...modelCall.turnFailed }),
          );
        assert.equal((await fixture.execution(execution.id)).status, "running");
        const status = fixture.events.status("error");
        assert.ok(status.type === "agent_update");
        await fixture.deliver({
          ...status,
          agent: { ...status.agent, lastError: modelCall.agentError?.error },
        });

        const failed = await fixture.execution(execution.id);
        assert.deepEqual(failed.result, {
          status: "failed",
          reason: "agent_interrupted",
          modelCall,
        });
        const updated = await database.findWorkflowStepRunById(step.id);
        assert.equal(updated?.failureReason, reason);
        assert.deepEqual(updated?.output, { status: "failed", reason: "agent_interrupted" });
        const run = await database.findTriggerRunById(step.triggerRunId);
        assert.ok(run?.outcome === "accepted");
        assert.equal(run.failureReason, reason);
      } finally {
        await fixture.lifecycle.stop();
      }
    },
  );

  it.each([
    ["silent", "model_never_answered"],
    ["text", "step_hard_timeout"],
    ["tool", "step_hard_timeout"],
  ] as const)("explains a hard deadline with %s activity", async (activity, reason) => {
    const database = await createTestDatabase();
    const fixture = await turnEndFixture({
      database,
      organizationId: "org-model-deadline",
      workflow: true,
    });
    try {
      await database.setDaemonPresence(TEST_DAEMON_ID, "connected");
      const { execution, step } = await fixture.dispatch();
      assert.ok(step);
      await fixture.deliver(fixture.events.status("running"));
      if (activity === "silent") await fixture.deliver(fixture.events.text("  "));
      if (activity === "text") await fixture.deliver(fixture.events.text("working"));
      if (activity === "tool") await fixture.deliver(fixture.events.toolCall("Read", "running"));
      await fixture.clock.advance(IDLE_TIMEOUT_MS + 1);
      assert.equal((await fixture.execution(execution.id)).status, "running");
      await fixture.clock.advance(60 * 60_000);
      const run = await database.findTriggerRunById(step.triggerRunId);
      assert.ok(run?.outcome === "accepted");
      assert.equal(run.status, "timed_out");
      assert.equal(run.failureReason, reason);
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it.each(["reasoning", "daemon-lost", "hub-restarted"] as const)(
    "does not say the model never answered: %s",
    async (scenario) => {
      const database = await createTestDatabase();
      const fixture = await turnEndFixture({
        database,
        organizationId: "org-model-unwatched",
        workflow: true,
      });
      try {
        await database.setDaemonPresence(TEST_DAEMON_ID, "connected");
        const { step } = await fixture.dispatch();
        assert.ok(step);
        await fixture.deliver(fixture.events.status("running"));
        if (scenario === "reasoning")
          await fixture.deliver(
            fixture.stream({
              type: "timeline",
              provider: "claude",
              item: { type: "reasoning", text: "Reading the failure first." },
            }),
          );
        if (scenario === "daemon-lost") await database.setDaemonPresence(TEST_DAEMON_ID, "offline");
        if (scenario === "hub-restarted") {
          await fixture.lifecycle.stop();
          await fixture.lifecycle.recoverAgentExecutionDeadlines();
        }
        await database.recoverWorkflowDeadlines(new Date(fixture.clock.now() + 61 * 60_000));
        const run = await database.findTriggerRunById(step.triggerRunId);
        assert.ok(run?.outcome === "accepted");
        assert.equal(run.status, "timed_out");
        assert.doesNotMatch(run.failureReason ?? "", /^model_/u);
      } finally {
        await fixture.lifecycle.stop();
      }
    },
  );

  it("marks no watch gap at startup for a run which has no agent yet", async () => {
    const database = await createTestDatabase();
    const fixture = await turnEndFixture({
      database,
      organizationId: "org-model-unattached",
      workflow: true,
    });
    try {
      const { execution } = await fixture.dispatch();
      await testDatabaseRuntime(database).query(
        "update agent_executions set daemon_agent_id = null, result = null where id = $1",
        [execution.id],
      );
      await fixture.lifecycle.stop();
      await fixture.lifecycle.recoverAgentExecutionDeadlines();
      assert.equal((await fixture.execution(execution.id)).result, null);
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it.each([
    { recovery: "restart", deadline: "step_hard", reason: "step_hard_timeout" },
    { recovery: "reconnect", deadline: "whole_run", reason: "whole_run_timeout" },
    { recovery: "restart", deadline: "whole_run", reason: "model_rate_limited" },
  ] as const)(
    "explains a $deadline deadline as $reason after $recovery",
    async ({ recovery, deadline, reason }) => {
      const database = await createTestDatabase();
      const fixture = await turnEndFixture({
        database,
        organizationId: "org-model-watch-gap",
        workflow: true,
      });
      try {
        const { execution, step } = await fixture.dispatch();
        assert.ok(step);
        fixture.state.status = "running";
        await fixture.deliver(fixture.events.status("running"));
        if (reason === "model_rate_limited") {
          await fixture.deliver(
            fixture.stream({
              type: "turn_failed",
              provider: "claude",
              error: "private details",
              code: "rate_limit_error",
            }),
          );
        }

        if (recovery === "restart") {
          await fixture.restart();
        } else {
          const daemon = await database.findDaemonById(TEST_DAEMON_ID);
          assert.ok(daemon);
          await fixture.lifecycle.recoverDaemon(daemon);
          await fixture.flush();
        }

        if (deadline === "step_hard") {
          await fixture.clock.advance(60 * 60_000 + 1);
        } else {
          await database.recoverWorkflowDeadlines(new Date(fixture.clock.now() + 2 * 60 * 60_000));
        }
        const run = await database.findTriggerRunById(step.triggerRunId);
        assert.ok(run?.outcome === "accepted");
        assert.equal(run.status, "timed_out");
        assert.equal(run.deadlineKind, deadline);
        assert.equal(run.failureReason, reason);
        assert.match(
          JSON.stringify((await fixture.execution(execution.id)).result),
          /"watchGap":true/u,
        );
      } finally {
        await fixture.lifecycle.stop();
      }
    },
  );

  it.each([
    ["silent", "model_never_answered"],
    ["rate-limited", "model_rate_limited"],
    ["no-room", "No room on full before the deadline"],
    ["offline", "daemon full was offline until the deadline"],
  ] as const)("explains the whole run deadline after a sweep: %s", async (scenario, reason) => {
    const database = await createTestDatabase();
    const fixture = await turnEndFixture({
      database,
      organizationId: "org-model-sweep",
      workflow: true,
      laterStepIds: ["later"],
    });
    try {
      await database.setDaemonPresence(TEST_DAEMON_ID, "connected");
      const { execution, step } = await fixture.dispatch();
      assert.ok(step);
      const runtime = testDatabaseRuntime(database);
      const rateLimit = { error: "private details", code: "rate_limit_error" };
      if (scenario !== "silent")
        await fixture.deliver(
          fixture.stream({ type: "turn_failed", provider: "claude", ...rateLimit }),
        );
      if (scenario === "no-room" || scenario === "offline") {
        await runtime.query(
          "update daemons set slug = 'full', presence = 'offline' where id = $1",
          [TEST_DAEMON_ID],
        );
        await runtime.query(
          "update workflow_step_runs set output = $2 where trigger_run_id = $1 and step_id = 'later'",
          [
            step.triggerRunId,
            {
              daemon_wait: {
                daemons: [TEST_DAEMON_ID],
                agent_key: null,
                daemon: "full",
                agents: 1,
                limit: 1,
              },
              ...(scenario === "offline" ? { daemon_offline: { daemons: [TEST_DAEMON_ID] } } : {}),
            },
          ],
        );
      }
      await database.recoverWorkflowDeadlines(new Date(fixture.clock.now() + 2 * 60 * 60_000));
      const run = await database.findTriggerRunById(step.triggerRunId);
      assert.ok(run?.outcome === "accepted");
      assert.equal(run.deadlineKind, "whole_run");
      assert.equal(run.failureReason, reason);
      if (scenario !== "silent")
        assert.deepEqual((await fixture.execution(execution.id)).result, {
          status: "failed",
          reason: "whole_run_timeout",
          modelCall: { watching: true, turnFailed: rateLimit },
        });
    } finally {
      await fixture.lifecycle.stop();
    }
  });
});

describe("stop interrupt recovery", () => {
  it.each([
    { outcome: "target_gone", status: "revoked", expired: false, sessionOutcome: undefined },
    { outcome: "delivery_unconfirmed", status: "active", expired: true, sessionOutcome: undefined },
    { outcome: "coalesced", status: "active", expired: false, sessionOutcome: "coalesced" },
    { outcome: "confirmed", status: "active", expired: false, sessionOutcome: [PEER_ID] },
  ] as const)("completes as $outcome and releases the claim once", async (scenario) => {
    const database = await createTestDatabase();
    await seedStopExecution(database);
    vi.spyOn(database, "findDaemonById").mockResolvedValue({
      ...daemonRecord(),
      status: scenario.status,
    });
    const store = database.stopInterrupts;
    // PgDatabase builds a store per read; pin one so the spies see the lifecycle's calls.
    vi.spyOn(database, "stopInterrupts", "get").mockReturnValue(store);
    const claimOriginal = store.claim.bind(store);
    const claim = vi.spyOn(store, "claim").mockImplementation(async (id, token, generation) => {
      const acquired = await claimOriginal(id, token, generation);
      assert.ok(acquired);
      return { state: { approvedPeerIds: [PEER_ID] }, expired: scenario.expired };
    });
    const complete = vi.spyOn(store, "complete");
    const release = vi.spyOn(store, "release");
    const sessionOutcome = scenario.sessionOutcome;
    const session = vi
      .spyOn(AgentSessions.prototype, "interruptStoppedExecution")
      .mockResolvedValue(
        typeof sessionOutcome === "string" ? sessionOutcome : sessionOutcome?.slice(),
      );
    const lifecycle = createLifecycle(database, new AcknowledgementConnection());
    try {
      await lifecycle.recoverPendingHubActions(DAEMON_ID);

      assert.equal(claim.mock.calls.length, 1);
      const call = claim.mock.calls[0];
      assert.ok(call);
      const [id, token, generation] = call;
      assert.equal(id, EXECUTION_ID);
      assert.ok(token);
      assert.equal(generation, null);
      assert.deepEqual(complete.mock.calls, [[EXECUTION_ID, token, scenario.outcome]]);
      assert.deepEqual(release.mock.calls, [[EXECUTION_ID, token]]);
      const [completedAt] = complete.mock.invocationCallOrder;
      const [releasedAt] = release.mock.invocationCallOrder;
      assert.ok(completedAt);
      assert.ok(releasedAt);
      assert.ok(completedAt < releasedAt);
      assert.equal(session.mock.calls.length, sessionOutcome === undefined ? 0 : 1);
      const peer = await database.findAgentExecutionById(PEER_ID);
      assert.ok(peer);
      assert.equal(peer.status, scenario.outcome === "confirmed" ? "failed" : "spawning");
      if (scenario.outcome === "confirmed") {
        assert.deepEqual(peer.result, { status: "failed", reason: "agent_interrupted" });
        assert.equal(peer.hubAction, null);
      }
    } finally {
      session.mockRestore();
      await lifecycle.stop();
    }
  });
});

async function seedStopExecution(database: Database): Promise<void> {
  const input = {
    organizationId: "org-stop-test",
    ...(await seedExecutionTarget(database, "org-stop-test")),
    machineId: null,
    daemonId: DAEMON_ID,
    triggerContext: {},
    outputContext: {},
  };
  await database.insertAgentExecution({ ...input, id: EXECUTION_ID });
  await database.insertAgentExecution({ ...input, id: PEER_ID });
  await database.transitionAgentExecution(EXECUTION_ID, "failed", {
    result: { status: "canceled" },
    hubAction: "interrupt",
  });
}

describe("execution workspace title", () => {
  const executionId = "e6a296d1-1f0c-4c4e-9b2a-000000000000";

  it("defaults to the trigger name and the execution prefix", () => {
    assert.equal(
      executionWorkspaceTitle({ triggerName: "paseo-pr-triage" }, executionId),
      "Hub · paseo-pr-triage · e6a296d1",
    );
  });

  it("prefers an authored title, trimmed and clamped to the daemon limit", () => {
    assert.equal(
      executionWorkspaceTitle(
        { triggerName: "intake", title: "  Intake · e6a296d1  " },
        executionId,
      ),
      "Intake · e6a296d1",
    );
    assert.equal(
      executionWorkspaceTitle(
        { triggerName: "intake", title: `${"x".repeat(MAX_EXPLICIT_AGENT_TITLE_CHARS)} tail` },
        executionId,
      ),
      "x".repeat(MAX_EXPLICIT_AGENT_TITLE_CHARS),
    );
    assert.equal(
      executionWorkspaceTitle({ triggerName: "intake", title: "   " }, executionId),
      "Hub · intake · e6a296d1",
    );
  });
});

it("re-arms the idle deadline when a concurrent refresh wins over expiry", async () => {
  const organizationId = "org-deadline-rearm";
  const database = await createTestDatabase({ organizationIds: [organizationId] });
  const fixture = await turnEndFixture({ database, organizationId });
  try {
    const { execution } = await fixture.dispatch();
    await fixture.deliver(fixture.events.status("idle"));
    const retryDelay = 1_000;
    const transitionOriginal = database.transitionAgentExecution.bind(database);
    const transition = vi
      .spyOn(database, "transitionAgentExecution")
      .mockImplementationOnce(async (id, status, fields) => {
        const now = fixture.clock.now();
        await database.setAgentExecutionIdleDeadline(
          id,
          new Date(now + retryDelay),
          new Date(now - 1),
          new Date(now),
        );
        return transitionOriginal(id, status, fields);
      });

    await fixture.clock.advance(IDLE_TIMEOUT_MS + retryDelay - 1);

    assert.equal(transition.mock.calls.length, 1);
    assert.equal((await fixture.execution(execution.id)).status, "running");
    await fixture.clock.advance(1);

    assert.equal(transition.mock.calls.length, 2);
    assert.deepEqual((await fixture.execution(execution.id)).result, {
      status: "failed",
      reason: "idle_timeout",
    });
  } finally {
    await fixture.lifecycle.stop();
  }
});

describe("durable Hub action acknowledgement state", () => {
  it("keeps the classified dispatch code in redacted error logs", () => {
    const diagnostic = serializeError(
      new DaemonDispatchFailure("github_authority_unavailable", {
        cause: Object.assign(new Error("credential detail must not be logged"), {
          code: "github_authority_unavailable",
        }),
      }),
    );

    assert.equal(diagnostic["code"], "github_authority_unavailable");
    const cause = diagnostic["cause"];
    assert.ok(typeof cause === "object" && cause !== null);
    assert.equal(Reflect.get(cause, "code"), "github_authority_unavailable");
    assert.equal(JSON.stringify(diagnostic).includes("credential detail"), false);
  });

  it.each(["spawning", "running"] as const)(
    "recovers %s delivery and observation when reconnects overlap after creation",
    async (status) => {
      const database = await createTestDatabase();
      const daemon = daemonRecord();
      await enrollTestDaemon(database, "org-reconnect", daemon.id);
      const seeded = await seedRun(database, "org-reconnect");
      const intent: LaunchMachineIntent = {
        kind: "launch_machine",
        organizationId: "org-reconnect",
        projectId: seeded.projectId,
        triggerRunId: seeded.runId,
        triggerName: "reconnect",
        environmentName: "runner",
        environment: {
          kind: "daemon",
          daemonId: daemon.id,
          authoredSlug: daemon.slug,
          cwd: "/repo",
        },
        agent: { provider: "codex" },
        prompt: "Full prompt ".repeat(100),
        allowOutputs: [],
        autoArchive: false,
        background: false,
        triggerContext: {},
        outputContext: {},
        configurationRevisionId: seeded.revisionId,
      };
      await database.insertAgentExecution({
        id: EXECUTION_ID,
        organizationId: intent.organizationId,
        projectId: intent.projectId,
        machineId: null,
        daemonId: daemon.id,
        triggerContext: {},
        outputContext: {},
        configurationRevisionId: intent.configurationRevisionId,
        launchIntent: intent,
      });
      if (status === "running") await database.transitionAgentExecution(EXECUTION_ID, "running");
      let started!: () => void;
      const sending = new Promise<void>((resolve) => {
        started = resolve;
      });
      let loseResponse!: (error: Error) => void;
      const response = new Promise<void>((_resolve, reject) => {
        loseResponse = reject;
      });
      const deliveries = new Map<string, string>();
      let creates = 0;
      let currentSends = 0;
      let subscriptions = 0;
      const agent = { id: AGENT_ID, workspaceId: "workspace-reconnect", status: "idle" as const };
      const agents: AgentConnection = {
        create: async () => {
          creates++;
          return agent;
        },
        get: async () => agent,
        restore: async () => true,
        control: async () => {},
        watch: async () => {
          subscriptions++;
          return () => {
            subscriptions--;
          };
        },
        send: async (_agentId, messageId, text) => {
          deliveries.set(messageId, text);
          started();
          await response;
        },
      };
      let connection: DaemonConnection = {
        agents,
        getProviderSnapshot: async () => {
          throw new Error("Provider catalog is not used");
        },
        refreshProviderSnapshot: async () => {},
        validateAgentConfiguration: async () => ({ valid: true }),
      };
      const lifecycle = createDaemonDispatchLifecycle({
        database,
        connectionForDaemon: () => connection,
        publicBaseUrl: "https://hub.test",
        completionTokenSecret: "test-secret",
      });
      try {
        const original = lifecycle.recoverDaemon(daemon);
        await sending;
        connection = {
          ...connection,
          agents: {
            ...agents,
            send: async (_agentId, messageId, text) => {
              currentSends++;
              assert.equal(deliveries.get(messageId), text);
              deliveries.set(messageId, text);
            },
          },
        };
        const replacement = lifecycle.recoverDaemon(daemon);
        loseResponse(new DaemonResponseLostError());
        await Promise.all([original, replacement]);
        assert.equal(currentSends, 1);
        assert.equal(creates, 1);
        assert.deepEqual([...deliveries], [[EXECUTION_ID, intent.prompt]]);
        assert.equal((await database.findAgentExecutionById(EXECUTION_ID))?.status, "running");
        assert.equal(lifecycle.activeExecutionObservationCount(), 1);
        assert.equal(subscriptions, 1);
      } finally {
        await lifecycle.stop();
      }
      assert.equal(subscriptions, 0);
    },
  );

  it.each([
    { found: "closed", reason: "daemon_restarted" },
    { found: "error", reason: "agent_interrupted" },
  ] as const)(
    "fails an execution whose agent is $found on reconnect with $reason",
    async ({ found, reason }) => {
      const database = await createTestDatabase();
      const daemon = daemonRecord();
      await enrollTestDaemon(database, "org-restart", daemon.id);
      const seeded = await seedRun(database, "org-restart");
      const intent: LaunchMachineIntent = {
        kind: "launch_machine",
        organizationId: "org-restart",
        projectId: seeded.projectId,
        triggerRunId: seeded.runId,
        triggerName: "restart",
        environmentName: "runner",
        environment: {
          kind: "daemon",
          daemonId: daemon.id,
          authoredSlug: daemon.slug,
          cwd: "/repo",
        },
        agent: { provider: "codex" },
        prompt: "Do the work",
        allowOutputs: [],
        autoArchive: false,
        background: false,
        triggerContext: {},
        outputContext: {},
        configurationRevisionId: seeded.revisionId,
      };
      await database.insertAgentExecution({
        id: EXECUTION_ID,
        organizationId: intent.organizationId,
        projectId: intent.projectId,
        machineId: null,
        daemonId: daemon.id,
        triggerContext: {},
        outputContext: {},
        configurationRevisionId: intent.configurationRevisionId,
        launchIntent: intent,
      });
      await database.transitionAgentExecution(EXECUTION_ID, "running");
      const lastError = found === "error" ? "API Error: 401 (private details)" : undefined;
      const agent = { id: AGENT_ID, workspaceId: "workspace-restart", status: found, lastError };
      const connection: DaemonConnection = {
        agents: {
          create: async () => agent,
          get: async () => agent,
          restore: async () => true,
          control: async () => {},
          watch: async () => () => {},
          send: async () => {},
        },
        getProviderSnapshot: async () => {
          throw new Error("Provider catalog is not used");
        },
        refreshProviderSnapshot: async () => {},
        validateAgentConfiguration: async () => ({ valid: true }),
      };
      const lifecycle = createDaemonDispatchLifecycle({
        database,
        connectionForDaemon: () => connection,
        publicBaseUrl: "https://hub.test",
        completionTokenSecret: "test-secret",
      });
      try {
        await lifecycle.recoverDaemon(daemon);
        const execution = await database.findAgentExecutionById(EXECUTION_ID);
        assert.deepEqual(execution?.result, {
          status: "failed",
          reason,
          ...(lastError === undefined ? {} : { modelCall: { agentError: { error: lastError } } }),
        });
      } finally {
        await lifecycle.stop();
      }
    },
  );

  it("logs a daemon execution recovery failure exactly once", async () => {
    const canary = "daemon-lifecycle-secret-4c09";
    const database = await createTestDatabase();
    const daemon = daemonRecord();
    const executionId = "00000000-0000-4000-8000-0000000000f1";
    const target = await seedExecutionTarget(database, "organization-lifecycle-log");
    await database.insertAgentExecution({
      ...target,
      id: executionId,
      organizationId: "organization-lifecycle-log",
      machineId: null,
      daemonId: daemon.id,
      triggerContext: {},
      outputContext: {},
    });
    vi.spyOn(database, "findAgentExecutionById").mockRejectedValueOnce(new Error(canary));
    const stream = new FailureLogStream();
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      connectionForDaemon: () => new AcknowledgementConnection(),
      publicBaseUrl: "http://hub.test",
      test: { logger: createLogger(stream) },
    });

    await lifecycle.recoverDaemon(daemon);

    assertOneFailure(stream, {
      operation: "daemon.execution.recover",
      component: "daemons",
      canary,
    });
    await lifecycle.stop();
  });

  const logLine = z.object({
    msg: z.string(),
    executionId: z.string().optional(),
    waitedMs: z.number().optional(),
  });

  it.each([
    { name: "after more than 10 minutes offline", presence: "offline", waitMs: 10 * 60_000 + 1 },
    { name: "never at exactly 10 minutes", presence: "offline", waitMs: 10 * 60_000 },
    { name: "never when a connected socket is replaced", presence: "connected", waitMs: 3_600_000 },
    { name: "once per outage across repeated recovery", presence: "offline", waitMs: 3_600_000 },
  ] as const)("warns on reconnect $name", async (input) => {
    const database = await createTestDatabase();
    const daemon = daemonRecord();
    const executionId = "00000000-0000-4000-8000-0000000000f2";
    const target = await seedExecutionTarget(database, "organization-lifecycle-wait");
    await database.insertAgentExecution({
      ...target,
      id: executionId,
      organizationId: "organization-lifecycle-wait",
      machineId: null,
      daemonId: daemon.id,
      triggerContext: {},
      outputContext: {},
    });
    const lines: string[] = [];
    const disconnectedAt = new Date("2026-01-01T00:00:00.000Z");
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      connectionForDaemon: () => new AcknowledgementConnection(),
      publicBaseUrl: "http://hub.test",
      test: {
        logger: createLogger({ write: (line: string) => void lines.push(line) }),
        deadlineClock: {
          now: () => disconnectedAt.getTime() + input.waitMs,
          schedule: () => () => {},
        },
      },
    });

    const reconnecting = { ...daemon, presence: input.presence, disconnectedAt };
    await lifecycle.recoverDaemon(reconnecting);
    await lifecycle.recoverDaemon(reconnecting);

    const warnings = lines
      .map((line) => logLine.parse(JSON.parse(line)))
      .filter(({ msg }) => msg === "run waited more than 10 minutes for its daemon");
    const expected = input.presence === "offline" && input.waitMs > 10 * 60_000;
    assert.deepEqual(
      warnings.map(({ executionId: id, waitedMs }) => ({ id, waitedMs })),
      expected ? [{ id: executionId, waitedMs: input.waitMs }] : [],
    );
    await lifecycle.stop();
  });

  it("owns a rejected daemon event without leaking it to the process", async () => {
    const fixture = await acknowledgementFixture();
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    vi.spyOn(fixture.database, "recordAgentExecutionHubAcknowledgement").mockRejectedValueOnce(
      new Error("database event write failed"),
    );

    try {
      await fixture.connection.emitObserved(turnCompleted());
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("defers workflow-owned terminal provider failure notification to the outbox", async () => {
    const database = await createTestDatabase();
    let failureHooks = 0;
    const provider: TriggerProvider = {
      name: "test",
      eventNames: ["manual.test"],
      match: () => Promise.resolve([]),
      onAgentExecutionFailed: async () => {
        failureHooks += 1;
      },
    };
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      connectionForDaemon: () => undefined,
      providers: [provider],
    });
    const target = await seedExecutionTarget(database, "org-workflow-terminal");
    const run = (
      await database.createAcceptedTriggerRun({
        organizationId: "org-workflow-terminal",
        ...target,
        providerEventReceiptId: await manualReceipt(
          database,
          "org-workflow-terminal",
          target.projectId,
        ),
        configuredTriggerName: "terminal",
        prompt: "raw",
        inputs: {},
        triggerContext: { provider: "test" },
        outputContext: { provider: "test" },
        deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
        stepIds: ["step"],
      })
    ).run;
    const step = (await database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const execution = await database.insertAgentExecution({
      id: "00000000-0000-4000-8000-0000000000dd",
      organizationId: run.organizationId,
      projectId: run.projectId,
      machineId: null,
      daemonId: DAEMON_ID,
      triggerContext: run.triggerContext,
      outputContext: run.outputContext,
      configurationRevisionId: run.configurationRevisionId,
      workflowStepRunId: step.id,
      deadlineAt: new Date("2000-01-01T00:00:00.000Z"),
      idleDeadlineAt: new Date("2000-01-01T00:00:00.000Z"),
    });
    await database.linkWorkflowStepRunExecution(step.id, execution.id);

    await lifecycle.recoverAgentExecutionDeadlines();

    assert.equal(failureHooks, 0);
    const pendingDelivery = await database.findTriggerRunById(run.id);
    assert.equal(pendingDelivery?.status, "timed_out");
    assert.equal(pendingDelivery?.outcome, "accepted");
    assert.equal(
      pendingDelivery?.outcome === "accepted"
        ? pendingDelivery.terminalNotificationDeliveredAt
        : null,
      null,
    );

    const engine = createDurableWorkflowHandler({
      database,
      entitlements: unlimitedEntitlementsFor(database),
      providers: [],
      onWorkflowRunTerminal: (terminalRun) => lifecycle.notifyWorkflowRunTerminal(terminalRun),
    }).engine;
    await engine.processAvailable();
    // The cycle only starts terminal delivery; stopping the engine waits for it.
    await engine.stop();

    const delivered = await database.findTriggerRunById(run.id);
    assert.equal(failureHooks, 1);
    assert.equal(
      delivered?.outcome === "accepted"
        ? delivered.terminalNotificationDeliveredAt !== null
        : false,
      true,
    );
    await lifecycle.stop();
  });

  it("ignores unrelated failed or canceled tools when finish_execution completes", async () => {
    const fixture = await acknowledgementFixture();
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);

    await fixture.connection.emit(toolCall("shell-call", "shell", "failed"));
    await fixture.connection.emit(toolCall("other-call", "other", "canceled"));
    await fixture.connection.emit(
      toolCall("finish-call", "mcp__hub__finish_execution", "completed"),
    );
    await fixture.connection.emit(
      toolCall("finish-call-retry", "hub.finish_execution", "canceled"),
    );
    await fixture.connection.emit(turnCompleted());
    await fixture.connection.emit(agentIdle());

    const execution = await fixture.database.findAgentExecutionById(EXECUTION_ID);
    assert.equal(execution?.hubActionAcknowledgements.finishExecutionCall?.callId, "finish-call");
    assert.equal(execution?.hubActionAcknowledgements.finishExecutionCall?.status, "completed");
    assert.deepEqual(fixture.connection.actions, ["archive"]);
    assert.notEqual(execution?.hubActionReadyAt, null);
    assert.notEqual(execution?.hubActionCompletedAt, null);
    await fixture.lifecycle.stop();
  });

  it.each([
    { description: "ordinary finish", reads: 3, records: true },
    { description: "OpenCode finish", name: "hub_finish_execution", reads: 3, records: true },
    { description: "continued finish", continuationKey: "continued", reads: 2, records: false },
    { description: "unrelated tool", name: "shell", reads: 1, records: false },
    { description: "unrecognised status", status: "unknown", reads: 1, records: false },
    { description: "missing call ID", missingCallId: true, reads: 1, records: false },
  ])("checks acknowledgement reads and writes for $description", async (scenario) => {
    const organizationId = "org-finish-ack";
    const database = await createTestDatabase({ organizationIds: [organizationId] });
    const { continuationKey } = scenario;
    const fixture = await turnEndFixture({
      database,
      organizationId,
      ...(continuationKey === undefined ? {} : { continuationKey }),
    });
    try {
      const { execution } = await fixture.dispatch();
      const read = vi.spyOn(database, "findAgentExecutionById");
      const record = vi.spyOn(database, "recordAgentExecutionHubAcknowledgement");
      const event = fixture.stream({
        type: "timeline",
        provider: "claude",
        item: {
          type: "tool_call",
          name: scenario.name ?? "mcp__hub__finish_execution",
          status: scenario.status ?? "completed",
          ...(scenario.missingCallId === true ? {} : { callId: "finish-call" }),
        },
      });
      await fixture.deliver(event);

      assert.deepEqual(
        read.mock.calls,
        Array.from({ length: scenario.reads }, () => [execution.id]),
      );
      assert.deepEqual(
        record.mock.calls,
        scenario.records
          ? [
              [
                execution.id,
                {
                  kind: "finish_execution",
                  callId: "finish-call",
                  status: "completed",
                  observedAt: new Date(event.timestamp),
                },
              ],
            ]
          : [],
      );
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it.each([
    "mcp__hub__finish_execution",
    "hub.finish_execution",
    "hub / finish_execution",
    "hub_finish_execution",
  ])("a %s call alone records the acknowledgement and completes nothing", async (name) => {
    const organizationId = "org-finish-name";
    const database = await createTestDatabase({ organizationIds: [organizationId] });
    const fixture = await turnEndFixture({ database, organizationId });
    try {
      const { execution } = await fixture.dispatch();
      const before = await database.findAgentExecutionById(execution.id);
      const event = fixture.stream({
        type: "timeline",
        provider: "claude",
        item: { type: "tool_call", name, status: "completed", callId: "finish-call" },
      });
      await fixture.deliver(event);

      const after = await database.findAgentExecutionById(execution.id);
      assert.deepEqual(after?.hubActionAcknowledgements.finishExecutionCall, {
        callId: "finish-call",
        status: "completed",
        observedAt: new Date(event.timestamp),
      });
      assert.equal(after?.status, before?.status);
      assert.equal(after?.completedByAgentAt, null);
      assert.equal(after?.completedAt, before?.completedAt);
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("archives after finish_execution reported by the omp provider's bridged tool title", async () => {
    const fixture = await acknowledgementFixture();
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);

    await fixture.connection.emit(toolCall("finish-call", "hub / finish_execution", "completed"));
    await fixture.connection.emit(turnCompleted());
    await fixture.connection.emit(agentIdle());

    const execution = await fixture.database.findAgentExecutionById(EXECUTION_ID);
    assert.equal(execution?.hubActionAcknowledgements.finishExecutionCall?.callId, "finish-call");
    assert.deepEqual(fixture.connection.actions, ["archive"]);
    await fixture.lifecycle.stop();
  });

  it.each(["running", "canceled"] as const)(
    "does not archive while finish_execution is %s",
    async (status) => {
      const fixture = await acknowledgementFixture();
      await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);

      await fixture.connection.emit(toolCall("finish-call", "hub.finish_execution", status));
      await fixture.connection.emit(turnCompleted());
      await fixture.connection.emit(agentIdle());

      const execution = await fixture.database.findAgentExecutionById(EXECUTION_ID);
      assert.deepEqual(fixture.connection.actions, []);
      assert.equal(execution?.hubActionReadyAt, null);
      assert.equal(execution?.hubActionCompletedAt, null);
      await fixture.lifecycle.stop();
    },
  );

  it("stops observing once recovery archives an execution whose acknowledgements are all durable", async () => {
    const fixture = await acknowledgementFixture();
    await recordDurableArchiveAcknowledgements(fixture.database);

    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);

    const execution = await fixture.database.findAgentExecutionById(EXECUTION_ID);
    assert.deepEqual(fixture.connection.actions, ["archive"]);
    assert.notEqual(execution?.hubActionCompletedAt, null);
    assert.equal(fixture.lifecycle.activeExecutionObservationCount(), 0);
    await fixture.lifecycle.stop();
  });

  it("stops observing when a slower recovery finishes watching after the archive completed", async () => {
    const fixture = await acknowledgementFixture();
    await recordDurableArchiveAcknowledgements(fixture.database);
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let watches = 0;
    const watch = fixture.connection.agents.watch.bind(fixture.connection.agents);
    fixture.connection.agents.watch = async (agentId, listener, authorize) => {
      watches += 1;
      if (watches === 1) await gate;
      return watch(agentId, listener, authorize);
    };

    const slow = fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    await vi.waitFor(() => assert.equal(watches, 1));
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    assert.deepEqual(fixture.connection.actions, ["archive"]);
    assert.equal(fixture.lifecycle.activeExecutionObservationCount(), 0);

    openGate();
    await slow;
    assert.equal(fixture.lifecycle.activeExecutionObservationCount(), 0);
    assert.equal(fixture.connection.observerCount(), 0);
    await fixture.lifecycle.stop();
  });

  it("resumes durable partial signals across restart and archives exactly once", async () => {
    const fixture = await acknowledgementFixture();
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    await fixture.connection.emit(toolCall("finish-call", "hub.finish_execution", "completed"));
    await fixture.lifecycle.stop();

    fixture.lifecycle = createLifecycle(fixture.database, fixture.connection);
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    assert.equal(
      (await fixture.database.findAgentExecutionById(EXECUTION_ID))?.hubActionReadyAt,
      null,
    );
    await fixture.connection.emit(turnCompleted());
    await fixture.lifecycle.stop();

    fixture.lifecycle = createLifecycle(fixture.database, fixture.connection);
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    assert.notEqual(
      (await fixture.database.findAgentExecutionById(EXECUTION_ID))?.hubActionAcknowledgements
        .terminalAt,
      null,
    );
    await fixture.connection.emit(agentIdle());

    fixture.lifecycle = createLifecycle(fixture.database, fixture.connection);
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    const execution = await fixture.database.findAgentExecutionById(EXECUTION_ID);
    assert.deepEqual(fixture.connection.actions, ["archive"]);
    assert.notEqual(execution?.hubActionReadyAt, null);
    assert.notEqual(execution?.hubActionCompletedAt, null);
    await fixture.lifecycle.stop();
  });
});

describe("an archive and a script in one directory", () => {
  it("holds the archive while the script runs and sends it when the script ends", async () => {
    const fixture = await acknowledgementFixture({
      launchIntent: agentLaunchIntent(DAEMON_ID, "/workspace"),
    });
    await recordDurableArchiveAcknowledgements(fixture.database);
    const release = fixture.lifecycle.directories.takeForScript(DAEMON_ID, "/workspace/app");

    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    assert.deepEqual(fixture.connection.actions, []);
    assert.equal(
      (await fixture.database.findAgentExecutionById(EXECUTION_ID))?.hubActionCompletedAt,
      null,
    );

    release();
    await vi.waitFor(async () => {
      const execution = await fixture.database.findAgentExecutionById(EXECUTION_ID);
      assert.notEqual(execution?.hubActionCompletedAt, null);
    });
    assert.deepEqual(fixture.connection.actions, ["archive"]);
    await fixture.lifecycle.stop();
  });
});

async function recordDurableArchiveAcknowledgements(database: Database): Promise<void> {
  const observedAt = ACKNOWLEDGED_AT;
  await database.recordAgentExecutionHubAcknowledgement(EXECUTION_ID, {
    kind: "finish_execution",
    callId: "finish-call",
    status: "completed",
    observedAt,
  });
  await database.recordAgentExecutionHubAcknowledgement(EXECUTION_ID, {
    kind: "terminal",
    observedAt,
  });
  await database.recordAgentExecutionHubAcknowledgement(EXECUTION_ID, { kind: "idle", observedAt });
}

async function acknowledgementFixture(options: { launchIntent?: LaunchMachineIntent } = {}) {
  const database = await createTestDatabase();
  const target = await seedExecutionTarget(database, "org-ack-test");
  await database.insertAgentExecution({
    ...target,
    id: EXECUTION_ID,
    organizationId: "org-ack-test",
    machineId: null,
    daemonId: DAEMON_ID,
    triggerContext: {},
    outputContext: {},
    ...options,
  });
  await database.saveAgentSession({
    id: SESSION_ID,
    organizationId: "org-ack-test",
    projectId: target.projectId,
    continuationKey: null,
    daemonId: DAEMON_ID,
    agentId: AGENT_ID,
    workspaceId: "workspace",
    compatibility: "test",
    capabilityTokenHash: "test",
    tools: [],
    creationOptions: {
      provider: "codex",
      cwd: "/workspace",
      env: {},
      toolPolicy: { preapproved: [] },
    },
  });
  await database.attachExecutionToSession(EXECUTION_ID, SESSION_ID);
  await database.attachAgentToExecution(EXECUTION_ID, DAEMON_ID, AGENT_ID);
  await database.transitionAgentExecution(EXECUTION_ID, "succeeded", {
    completedByAgent: true,
    hubAction: "archive",
  });
  const connection = new AcknowledgementConnection();
  return {
    database,
    connection,
    lifecycle: createLifecycle(database, connection),
  };
}

async function seedExecutionTarget(database: Database, organizationId: string) {
  const target = await seedProject(database, organizationId);
  await enrollTestDaemon(database, organizationId, DAEMON_ID);
  return target;
}

function createLifecycle(
  database: Database,
  connection: AcknowledgementConnection,
): DaemonDispatchLifecycle {
  return createDaemonDispatchLifecycle({
    database,
    publicBaseUrl: "http://hub.test",
    completionTokenSecret: "test-secret",
    connectionForDaemon: (daemonId) => (daemonId === DAEMON_ID ? connection : undefined),
  });
}

class AcknowledgementConnection implements DaemonConnection {
  readonly agents: AgentConnection = {
    create: async () => {
      throw new Error("not used");
    },
    get: async () => {
      throw new Error("not used");
    },
    send: async () => {
      throw new Error("not used");
    },
    restore: async () => {
      throw new Error("not used");
    },
    control: async (_agentId, _workspaceId, action) => {
      this.actions.push(action);
    },
    watch: async (_agentId, listener) =>
      this.on((event) => {
        if (event.type === "agent_stream") listener(event);
        else
          listener({
            type: "agent_update",
            agent: { id: event.agentId, workspaceId: "workspace", status: event.agent.status },
            timestamp: event.timestamp,
          });
      }),
  };
  readonly actions: Array<"interrupt" | "archive"> = [];
  private readonly handlers = new Set<(event: DaemonEvent) => void | Promise<void>>();

  observerCount(): number {
    return this.handlers.size;
  }

  on(handler: (event: DaemonEvent) => void | Promise<void>): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async emit(event: DaemonEvent): Promise<void> {
    for (const handler of this.handlers) await handler(event);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async emitObserved(event: DaemonEvent): Promise<void> {
    for (const handler of this.handlers) {
      await Promise.resolve(handler(event)).catch(() => undefined);
    }
  }

  async createAgent(): Promise<never> {
    throw new Error("not used");
  }

  async getProviderSnapshot(): Promise<never> {
    throw new Error("not used");
  }

  async refreshProviderSnapshot(): Promise<never> {
    throw new Error("not used");
  }

  async validateAgentConfiguration(): Promise<never> {
    throw new Error("not used");
  }
}

function toolCall(
  callId: string,
  name: string,
  status: "running" | "completed" | "failed" | "canceled",
): DaemonEvent {
  return {
    type: "agent_stream",
    executionId: EXECUTION_ID,
    agentId: AGENT_ID,
    timestamp: ACKNOWLEDGED_AT.toISOString(),
    event: {
      type: "timeline",
      provider: "test",
      item: { type: "tool_call", callId, name, status },
    },
  };
}

describe("dispatch retries transient failures", () => {
  const poolTimeout = () => new Error("timeout exceeded when trying to connect");

  async function dispatchFixture(overrides: { deadlineClock?: ExecutionDeadlineClock } = {}) {
    const database = await createTestDatabase({ organizationIds: ["org-1"] });
    await enrollTestDaemon(database, "org-1");
    const project = await database.createProject({
      organizationId: "org-1",
      name: "Dispatch",
      slug: "dispatch",
      createdByUserId: "user-1",
    });
    const revision = await database.insertProjectConfigurationRevision({
      projectId: project.id,
      sourceKind: "manual",
      sourceEvidence: { kind: "test" },
      normalizedConfiguration: { environments: [], triggers: [] },
      contentHash: "dispatch-test",
      createdByUserId: "user-1",
    });
    await database.activateProjectConfigurationRevision(project.id, revision.id, []);
    const run = (
      await database.createAcceptedTriggerRun({
        organizationId: "org-1",
        projectId: project.id,
        configurationRevisionId: revision.id,
        providerEventReceiptId: await manualReceipt(database, "org-1", project.id),
        configuredTriggerName: "dispatch",
        prompt: "raw",
        inputs: {},
        triggerContext: {},
        outputContext: {},
        deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
        stepIds: ["step"],
      })
    ).run;
    const intent: LaunchMachineIntent = {
      kind: "launch_machine",
      organizationId: "org-1",
      projectId: project.id,
      triggerRunId: run.id,
      triggerName: "dispatch",
      environmentName: "runner",
      environment: {
        kind: "daemon",
        daemonId: TEST_DAEMON_ID,
        authoredSlug: "runner",
        cwd: "/repo",
      },
      agent: { provider: "codex" },
      prompt: "Do the work",
      allowOutputs: [],
      autoArchive: false,
      background: false,
      triggerContext: {},
      outputContext: {},
      configurationRevisionId: revision.id,
    };
    const calls = { creates: [] as string[], sends: [] as string[] };
    const agent = { id: AGENT_ID, workspaceId: "workspace-dispatch", status: "idle" as const };
    const agents: AgentConnection = {
      create: async (key) => {
        calls.creates.push(key);
        return agent;
      },
      get: async () => agent,
      restore: async () => true,
      control: async () => {},
      watch: async () => () => {},
      send: async (_agentId, messageId) => {
        calls.sends.push(messageId);
      },
    };
    const sleeps: number[] = [];
    const sleepHooks: (() => void)[] = [];
    const stream = new FailureLogStream();
    let currentAgents = agents;
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      connectionForDaemon: () => ({
        agents: currentAgents,
        getProviderSnapshot: async () => {
          throw new Error("not used");
        },
        refreshProviderSnapshot: async () => {},
        validateAgentConfiguration: async () => ({ valid: true }),
      }),
      publicBaseUrl: "https://hub.test",
      completionTokenSecret: "test-secret",
      test: {
        logger: createLogger(stream),
        ...overrides,
        retry: {
          sleep: async (milliseconds) => {
            sleeps.push(milliseconds);
            sleepHooks.shift()?.();
          },
          random: () => 1,
        },
      },
    });
    const replaceConnection = () => {
      currentAgents = { ...agents };
    };
    const replaceConnectionDuringNextSleep = () => sleepHooks.push(replaceConnection);
    const duringNextSleep = (hook: () => void) => sleepHooks.push(hook);
    return {
      database,
      intent,
      lifecycle,
      calls,
      sleeps,
      stream,
      agents,
      replaceConnection,
      replaceConnectionDuringNextSleep,
      duringNextSleep,
    };
  }

  async function standaloneBillingFixture(
    findIssueCommentByMarker: GitHubCommentClient["findIssueCommentByMarker"],
  ) {
    const { database, intent, lifecycle: unusedLifecycle, stream } = await dispatchFixture();
    await unusedLifecycle.stop();
    const context = githubBillingTriggerContext();
    const createIssueComment = vi.fn(async () => ({ id: 2 }));
    const provider = createGitHubTriggerProvider({
      configurationStoreForProject: () => {
        throw new Error("not used");
      },
      reactions: { createReaction: async () => null, deleteReaction: async () => {} },
      comments: {
        findIssueCommentByMarker,
        createIssueComment,
        createCommitComment: async () => ({ id: 0 }),
      },
      billingUrlForOrganization: async () => "https://hub.test/settings/billing",
    });
    const failure = new DaemonDispatchFailure(GITHUB_BILLING_DENIAL);
    const connection = new AcknowledgementConnection();
    vi.spyOn(connection.agents, "create").mockRejectedValue(failure);
    const createBillingLifecycle = () =>
      createDaemonDispatchLifecycle({
        database,
        connectionForDaemon: () => connection,
        providers: [provider],
        publicBaseUrl: "https://hub.test",
        completionTokenSecret: "test-secret",
        test: { logger: createLogger(stream) },
      });
    const launch = { ...intent, triggerContext: context, outputContext: context };
    async function handoff() {
      const lifecycle = createBillingLifecycle();
      try {
        return await lifecycle.handoffLaunchMachineIntent(launch);
      } finally {
        await lifecycle.stop();
      }
    }
    return {
      database,
      launch,
      createBillingLifecycle,
      createIssueComment,
      failure,
      handoff,
      stream,
    };
  }

  it("skips a standalone execution limit notice when the GitHub marker already exists", async () => {
    const findIssueCommentByMarker = vi.fn(async ({ marker }: { marker: string }) =>
      marker === "<!-- paseo-notice:execution-limit:test%2Ddelivery:92 -->" ? 1 : undefined,
    );
    const fixture = await standaloneBillingFixture(findIssueCommentByMarker);
    const lifecycle = fixture.createBillingLifecycle();
    try {
      await assert.rejects(
        () => lifecycle.dispatchLaunchMachineIntent(fixture.launch),
        fixture.failure,
      );
      assert.equal(findIssueCommentByMarker.mock.calls.length, 1);
      assert.equal(fixture.createIssueComment.mock.calls.length, 0);
    } finally {
      await lifecycle.stop();
    }
  });

  it("posts once when a standalone failure is redelivered after a lookup error", async () => {
    const findIssueCommentByMarker = vi
      .fn<GitHubCommentClient["findIssueCommentByMarker"]>()
      .mockRejectedValueOnce(new Error("GitHub unavailable"))
      .mockResolvedValue(undefined);
    const fixture = await standaloneBillingFixture(findIssueCommentByMarker);
    const first = await fixture.handoff();
    assert.equal(findIssueCommentByMarker.mock.calls.length, 1);
    assert.equal(fixture.createIssueComment.mock.calls.length, 0);
    assert.ok(
      fixture.stream
        .records()
        .some((record) => record["operation"] === "daemon.provider.execution-fail"),
    );
    assert.equal(
      (await fixture.database.findAgentExecutionById(first.execution.id))?.status,
      "failed",
    );

    // A missing daemon during a new handoff drives the existing failure through the hook again.
    vi.spyOn(fixture.database, "findDaemonForOrganization").mockResolvedValue(undefined);
    const second = await fixture.handoff();
    assert.equal(second.execution.id, first.execution.id);
    assert.equal(findIssueCommentByMarker.mock.calls.length, 2);
    assert.equal(fixture.createIssueComment.mock.calls.length, 1);
  });

  it.each([
    { phase: "claimed", deadlineAt: null, message: "durable execution cannot be resumed" },
    {
      phase: "prepared",
      deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
      message: "durable execution has no deadline",
    },
  ])("rejects a $phase durable dispatch without a deadline", async ({ deadlineAt, message }) => {
    const { database, intent, lifecycle, calls } = await dispatchFixture();
    const id = durableExecutionId(intent);
    const execution = await database.insertAgentExecution({
      id,
      organizationId: intent.organizationId,
      projectId: intent.projectId,
      daemonId: intent.environment.daemonId,
      machineId: null,
      triggerContext: intent.triggerContext,
      outputContext: intent.outputContext,
      configurationRevisionId: intent.configurationRevisionId,
      launchIntent: intent,
      ...(deadlineAt === null ? {} : { deadlineAt }),
    });
    const prepare = vi
      .spyOn(database, "prepareAgentExecutionForDispatch")
      .mockResolvedValue({ ...execution, deadlineAt: null });

    try {
      await assert.rejects(() => lifecycle.handoffLaunchMachineIntent(intent), {
        message: `${message}: ${id}`,
      });
      assert.equal(prepare.mock.calls.length, deadlineAt === null ? 0 : 1);
      assert.deepEqual(calls, { creates: [], sends: [] });
    } finally {
      await lifecycle.stop();
    }
  });

  it("rejects dispatch when the trigger run no longer matches the launch authority", async () => {
    const { database, intent, lifecycle, calls } = await dispatchFixture();
    const insert = vi.spyOn(database, "insertAgentExecution");
    vi.spyOn(database, "findTriggerRunById").mockResolvedValue(undefined);
    try {
      await assert.rejects(() => lifecycle.dispatchLaunchMachineIntent(intent), {
        name: "DaemonDispatchFailure",
        message: "daemon dispatch failed: tenant_authority_mismatch",
      });
      assert.equal(insert.mock.calls.length, 0);
      assert.deepEqual(calls, { creates: [], sends: [] });
    } finally {
      await lifecycle.stop();
    }
  });

  it("does not complete an execution that disappears after the callback token check", async () => {
    const { database, intent, lifecycle } = await dispatchFixture();
    try {
      const { execution } = await lifecycle.dispatchLaunchMachineIntent(intent);
      const executionId = execution.id;
      const find = vi
        .spyOn(database, "findAgentExecutionById")
        .mockResolvedValueOnce(execution)
        .mockResolvedValueOnce(undefined);
      const transition = vi.spyOn(database, "transitionAgentExecution");
      const token = deriveAgentExecutionCompletionToken("test-secret", executionId);
      await assert.rejects(
        () => lifecycle.completeAgentExecutionFromCallback({ executionId, token }),
        {
          name: "AgentExecutionCompletionFailure",
          message: "agent execution completion failed: not_found",
        },
      );
      assert.deepEqual(find.mock.calls, [[executionId], [executionId]]);
      assert.equal(transition.mock.calls.length, 0);
    } finally {
      await lifecycle.stop();
    }
  });

  it("preserves the recovery error when execution authority disappears before the resume check", async () => {
    const { database, intent, lifecycle, stream } = await dispatchFixture();
    const canResume = vi.fn(async () => true);
    const options: DaemonDispatchLifecycleOptions = {
      database,
      connectionForDaemon: () => new AcknowledgementConnection(),
      publicBaseUrl: "https://hub.test",
      completionTokenSecret: "test-secret",
      executionAuthority: {
        canResume,
        materialize: async () => ({ env: {} }),
        mintStepToken: () => Promise.reject(new Error("no script step runs here")),
        resolveSecrets: async () => [],
        recover: async () => {},
        onExecutionTerminal: async () => {},
        resourceCounts: () => ({ executionStates: 0, leases: 0, pendingMaterializations: 0 }),
        stop: async () => {},
      },
      test: { logger: createLogger(stream) },
    };
    const recovery = createDaemonDispatchLifecycle(options);
    const resume = vi.spyOn(AgentSessions.prototype, "canResumeAuthority");
    try {
      const { execution } = await lifecycle.dispatchLaunchMachineIntent(intent);
      await lifecycle.stop();
      resume.mockImplementationOnce(async (current, available) => {
        delete options.executionAuthority;
        return available(current.id);
      });

      await recovery.recoverDaemon({ ...daemonRecord(), id: TEST_DAEMON_ID });

      assert.equal(resume.mock.calls.length, 1);
      const [result] = resume.mock.results;
      assert.ok(result?.type === "return");
      await assert.rejects(result.value, {
        name: "TypeError",
        message: "Cannot read properties of undefined (reading 'canResume')",
      });
      assert.equal(canResume.mock.calls.length, 0);
      assert.equal((await database.findAgentExecutionById(execution.id))?.status, "running");
    } finally {
      resume.mockRestore();
      await recovery.stop();
      await lifecycle.stop();
    }
  });

  it("retries a pool timeout before the agent is created and launches it once", async () => {
    const { database, intent, lifecycle, calls, sleeps } = await dispatchFixture();
    vi.spyOn(database, "saveAgentSession")
      .mockRejectedValueOnce(poolTimeout())
      .mockRejectedValueOnce(poolTimeout());
    try {
      const result = await lifecycle.dispatchLaunchMachineIntent(intent);
      assert.equal(result.agentId, AGENT_ID);
      assert.deepEqual(sleeps, [250, 500]);
      assert.equal(calls.creates.length, 1);
      assert.deepEqual(calls.sends, [result.execution.id]);
      assert.equal((await database.findAgentExecutionById(result.execution.id))?.status, "running");
    } finally {
      await lifecycle.stop();
    }
  });

  it("retries after the agent was created without creating a second one", async () => {
    const { database, intent, lifecycle, calls, sleeps } = await dispatchFixture();
    vi.spyOn(database, "attachAgentToExecution").mockRejectedValueOnce(poolTimeout());
    try {
      const result = await lifecycle.dispatchLaunchMachineIntent(intent);
      assert.deepEqual(sleeps, [250]);
      assert.equal(calls.creates.length, 1, "the saved session already holds the agent");
      assert.deepEqual(calls.sends, [result.execution.id]);
    } finally {
      await lifecycle.stop();
    }
  });

  it("does not retry once the prompt send has started", async () => {
    const { database, intent, lifecycle, calls, sleeps, stream } = await dispatchFixture();
    vi.spyOn(database, "transitionAgentExecution").mockRejectedValueOnce(poolTimeout());
    try {
      await assert.rejects(lifecycle.dispatchLaunchMachineIntent(intent));
      assert.deepEqual(sleeps, []);
      assert.equal(calls.sends.length, 1);
      assert.equal(
        stream.records().some((record) => record["operation"] === "daemon.dispatch"),
        true,
      );
    } finally {
      await lifecycle.stop();
    }
  });

  it("reports one failure with the attempt count when the attempts run out", async () => {
    const { database, intent, lifecycle, calls, sleeps, stream } = await dispatchFixture();
    vi.spyOn(database, "saveAgentSession").mockRejectedValue(poolTimeout());
    try {
      await assert.rejects(lifecycle.dispatchLaunchMachineIntent(intent));
      assert.equal(sleeps.length, 5);
      assert.equal(calls.creates.length, 0);
      assert.equal(calls.sends.length, 0);
      const failures = stream
        .records()
        .filter((record) => record["operation"] === "daemon.dispatch");
      assert.equal(failures.length, 1);
      assert.match(JSON.stringify(failures[0]), /"attempts":6/u);
    } finally {
      await lifecycle.stop();
    }
  });

  it("repeats a dispatch whose daemon response was lost on the same connection", async () => {
    const { database, intent, lifecycle, calls, sleeps, agents } = await dispatchFixture();
    vi.spyOn(agents, "get")
      .mockRejectedValueOnce(new DaemonResponseLostError())
      .mockResolvedValue({ id: AGENT_ID, workspaceId: "workspace-dispatch", status: "idle" });
    try {
      const result = await lifecycle.dispatchLaunchMachineIntent(intent);
      assert.deepEqual(sleeps, [250]);
      assert.equal(calls.creates.length, 1);
      assert.deepEqual(calls.sends, [result.execution.id]);
      const stored = await database.findAgentExecutionById(result.execution.id);
      assert.equal(stored?.status, "running");
      assert.equal(stored?.agentSessionAction, "created");
    } finally {
      await lifecycle.stop();
    }
  });

  it("leaves a lost response alone once the connection was replaced", async () => {
    const { database, intent, lifecycle, calls, sleeps, agents, replaceConnection } =
      await dispatchFixture();
    vi.spyOn(agents, "get").mockImplementationOnce(async () => {
      replaceConnection();
      throw new DaemonResponseLostError();
    });
    try {
      await assert.rejects(lifecycle.dispatchLaunchMachineIntent(intent), DaemonResponseLostError);
      assert.deepEqual(sleeps, []);
      assert.equal(calls.sends.length, 0);
      const [pending] = await database.findPendingAgentExecutions();
      assert.equal(pending?.status, "spawning");
    } finally {
      await lifecycle.stop();
    }
  });

  it("does not repeat once the connection was replaced while waiting to repeat", async () => {
    const { database, intent, lifecycle, calls, sleeps, agents, replaceConnectionDuringNextSleep } =
      await dispatchFixture();
    const get = vi.spyOn(agents, "get").mockRejectedValue(new DaemonResponseLostError());
    replaceConnectionDuringNextSleep();
    try {
      await assert.rejects(lifecycle.dispatchLaunchMachineIntent(intent), DaemonResponseLostError);
      assert.deepEqual(sleeps, [250]);
      assert.equal(get.mock.calls.length, 1);
      assert.equal(calls.sends.length, 0);
      const [pending] = await database.findPendingAgentExecutions();
      assert.equal(pending?.status, "spawning");
    } finally {
      await lifecycle.stop();
    }
  });

  it("still reports the agent as created when recording that fails once", async () => {
    const { database, intent, lifecycle, calls } = await dispatchFixture();
    const attach = database.attachExecutionToSession.bind(database);
    let failed = false;
    vi.spyOn(database, "attachExecutionToSession").mockImplementation(
      async (executionId, sessionId, action) => {
        if (action === "created" && !failed) {
          failed = true;
          throw poolTimeout();
        }
        return attach(executionId, sessionId, action);
      },
    );
    try {
      const result = await lifecycle.dispatchLaunchMachineIntent(intent);
      const stored = await database.findAgentExecutionById(result.execution.id);
      assert.equal(stored?.agentSessionAction, "created");
      assert.deepEqual(calls.sends, [result.execution.id]);
    } finally {
      await lifecycle.stop();
    }
  });

  it("does not repeat a prompt send whose response was lost", async () => {
    const { database, intent, lifecycle, calls, sleeps, agents } = await dispatchFixture();
    vi.spyOn(agents, "send").mockImplementationOnce(async (_agentId, messageId) => {
      calls.sends.push(messageId);
      throw new DaemonResponseLostError();
    });
    try {
      await assert.rejects(lifecycle.dispatchLaunchMachineIntent(intent), DaemonResponseLostError);
      assert.deepEqual(sleeps, []);
      assert.equal(calls.sends.length, 1);
      const [pending] = await database.findPendingAgentExecutions();
      assert.equal(pending?.status, "spawning");
    } finally {
      await lifecycle.stop();
    }
  });

  it("keeps the execution pending when every attempt loses its response", async () => {
    const { database, intent, lifecycle, calls, sleeps, agents } = await dispatchFixture();
    vi.spyOn(agents, "get").mockRejectedValue(new DaemonResponseLostError());
    try {
      await assert.rejects(lifecycle.dispatchLaunchMachineIntent(intent), DaemonResponseLostError);
      assert.equal(sleeps.length, 5);
      assert.equal(calls.sends.length, 0);
      const [pending] = await database.findPendingAgentExecutions();
      assert.equal(pending?.status, "spawning");
    } finally {
      await lifecycle.stop();
    }
  });

  it("does not start another attempt once the caller timed out while waiting to repeat", async () => {
    const scheduled: { delayMs: number; fire: () => Promise<void> }[] = [];
    const deadlineClock: ExecutionDeadlineClock = {
      now: () => Date.now(),
      schedule: (fire, delayMs) => {
        scheduled.push({ delayMs, fire });
        return () => {};
      },
    };
    const { intent, lifecycle, calls, agents, duringNextSleep } = await dispatchFixture({
      deadlineClock,
    });
    vi.spyOn(agents, "get").mockRejectedValue(new DaemonResponseLostError());
    const dispatch = vi.spyOn(AgentSessions.prototype, "dispatch");
    duringNextSleep(() => {
      for (const timer of scheduled) if (timer.delayMs === 1_000) void timer.fire();
    });
    try {
      await assert.rejects(
        lifecycle.dispatchLaunchMachineIntent({ ...intent, startupTimeoutMs: 1_000 }),
      );
      for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(dispatch.mock.calls.length, 1, "a repeat started after the caller gave up");
      assert.equal(calls.sends.length, 0);
    } finally {
      dispatch.mockRestore();
      await lifecycle.stop();
    }
  });

  const recovered = () => ({ ...daemonRecord(), id: TEST_DAEMON_ID });

  it("recovery repeats a lost daemon response before the prompt is sent", async () => {
    const { database, intent, lifecycle, calls, sleeps, agents } = await dispatchFixture();
    const agent = { id: AGENT_ID, workspaceId: "workspace-dispatch", status: "idle" as const };
    let losses = 7;
    vi.spyOn(agents, "get").mockImplementation(async () => {
      if (losses-- > 0) throw new DaemonResponseLostError();
      return agent;
    });
    try {
      await assert.rejects(lifecycle.dispatchLaunchMachineIntent(intent), DaemonResponseLostError);
      const [pending] = await database.findPendingAgentExecutions();
      assert.equal(pending?.status, "spawning");
      sleeps.length = 0;

      await lifecycle.recoverDaemon(recovered());

      assert.deepEqual(sleeps, [250]);
      assert.deepEqual(calls.sends, pending ? [pending.id] : []);
      assert.equal((await database.findAgentExecutionById(pending?.id ?? ""))?.status, "running");
    } finally {
      await lifecycle.stop();
    }
  });

  it("recovery never sends the prompt a second time when the send response is lost", async () => {
    const { database, intent, lifecycle, calls, sleeps, agents } = await dispatchFixture();
    vi.spyOn(agents, "send").mockImplementation(async (_agentId, messageId) => {
      calls.sends.push(messageId);
      throw new DaemonResponseLostError();
    });
    try {
      await assert.rejects(lifecycle.dispatchLaunchMachineIntent(intent), DaemonResponseLostError);
      assert.equal(calls.sends.length, 1);
      sleeps.length = 0;

      await lifecycle.recoverDaemon(recovered());

      assert.equal(calls.sends.length, 2, "recovery sends once and does not repeat the send");
      assert.deepEqual(sleeps, []);
      const [pending] = await database.findPendingAgentExecutions();
      assert.equal(pending?.status, "spawning");
    } finally {
      await lifecycle.stop();
    }
  });

  it("recovery leaves a database retry to the replacement connection's recovery", async () => {
    const {
      database,
      intent,
      lifecycle,
      calls,
      sleeps,
      agents,
      replaceConnection,
      duringNextSleep,
    } = await dispatchFixture();
    const get = vi.spyOn(agents, "get").mockRejectedValue(new DaemonResponseLostError());
    try {
      await assert.rejects(lifecycle.dispatchLaunchMachineIntent(intent), DaemonResponseLostError);
      const [waiting] = await database.findPendingAgentExecutions();
      get.mockResolvedValue({ id: AGENT_ID, workspaceId: "workspace-dispatch", status: "idle" });
      vi.spyOn(database, "attachAgentToExecution").mockRejectedValueOnce(poolTimeout());
      duringNextSleep(replaceConnection);
      sleeps.length = 0;

      await lifecycle.recoverDaemon(recovered());
      assert.equal(calls.sends.length, 0, "the old connection's recovery sent on the replacement");
      await lifecycle.recoverDaemon(recovered());

      assert.equal(calls.sends.length, 1);
      assert.equal((await database.findAgentExecutionById(waiting?.id ?? ""))?.status, "running");
    } finally {
      await lifecycle.stop();
    }
  });

  it("keeps repeating a first dispatch after a database error when the connection was replaced", async () => {
    const { database, intent, lifecycle, calls, sleeps, replaceConnection, duringNextSleep } =
      await dispatchFixture();
    vi.spyOn(database, "attachAgentToExecution").mockRejectedValueOnce(poolTimeout());
    duringNextSleep(replaceConnection);
    try {
      const result = await lifecycle.dispatchLaunchMachineIntent(intent);
      assert.deepEqual(sleeps, [250]);
      assert.deepEqual(calls.sends, [result.execution.id]);
      assert.equal((await database.findAgentExecutionById(result.execution.id))?.status, "running");
    } finally {
      await lifecycle.stop();
    }
  });

  it("keeps repeating a first dispatch after a database error when shutdown starts", async () => {
    const { database, intent, lifecycle, duringNextSleep } = await dispatchFixture();
    vi.spyOn(database, "attachAgentToExecution").mockRejectedValueOnce(poolTimeout());
    const dispatch = vi.spyOn(AgentSessions.prototype, "dispatch");
    duringNextSleep(() => void lifecycle.stop());
    try {
      await lifecycle.dispatchLaunchMachineIntent(intent).catch(() => undefined);
      assert.equal(dispatch.mock.calls.length, 2, "the database retry was dropped on shutdown");
    } finally {
      dispatch.mockRestore();
      await lifecycle.stop();
    }
  });

  it("fails at once on an error that is not transient", async () => {
    const { database, intent, lifecycle, sleeps } = await dispatchFixture();
    vi.spyOn(database, "saveAgentSession").mockRejectedValueOnce(new Error("constraint violated"));
    try {
      await assert.rejects(lifecycle.dispatchLaunchMachineIntent(intent));
      assert.deepEqual(sleeps, []);
    } finally {
      await lifecycle.stop();
    }
  });
});

function daemonRecord(): DaemonRecord {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: DAEMON_ID,
    slug: "daemon-lifecycle",
    machineId: "machine-lifecycle",
    serverId: "server-lifecycle",
    daemonPublicKey: "public-key",
    credentialVerifier: "verifier",
    permissions: ["hub.execute"],
    registeredByApiKeyId: null,
    registeredByCliCredentialId: null,
    status: "active",
    presence: "connected",
    connectedAt: now,
    disconnectedAt: null,
    daemonVersion: null,
    lastCloseCode: null,
    lastCloseReason: null,
    lastSeenAt: now,
    createdAt: now,
  };
}

function turnCompleted(): DaemonEvent {
  return {
    type: "agent_stream",
    executionId: EXECUTION_ID,
    agentId: AGENT_ID,
    timestamp: ACKNOWLEDGED_AT.toISOString(),
    event: { type: "turn_completed", provider: "test" },
  };
}

function agentIdle(): DaemonEvent {
  return {
    type: "agent_update",
    executionId: EXECUTION_ID,
    agentId: AGENT_ID,
    timestamp: ACKNOWLEDGED_AT.toISOString(),
    agent: { id: AGENT_ID, status: "idle" },
  };
}
