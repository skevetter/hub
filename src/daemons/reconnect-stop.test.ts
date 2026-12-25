import assert from "node:assert/strict";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { afterAll, afterEach, beforeAll, beforeEach, describe, it, vi } from "vitest";
import { logger } from "../logger.js";
import { testPostgresContainer } from "../test-utils/postgres-container.js";
import { isCanceledExecution } from "../triggers/run-stop.js";
import { DaemonResponseLostError } from "./protocol.js";
import { HubHarness } from "./test-utils/hub-harness.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function durableResponseLostExecutionId(record: unknown, message: unknown): string | undefined {
  if (message !== "daemon.dispatch.durable failed" || !isRecord(record)) return undefined;
  if (record["operation"] !== "daemon.dispatch.durable" || record["component"] !== "daemons") {
    return undefined;
  }
  if (!(record["err"] instanceof DaemonResponseLostError)) return undefined;
  const diagnostic = record["diagnostic"];
  if (!isRecord(diagnostic) || typeof diagnostic["executionId"] !== "string") return undefined;
  return diagnostic["executionId"];
}

function dispatchRepeatExecutionId(record: unknown, message: unknown): string | undefined {
  if (message !== "agent dispatch lost a daemon response and will be repeated") return undefined;
  if (!isRecord(record) || typeof record["executionId"] !== "string") return undefined;
  return record["executionId"];
}

interface DispatchDecisionObserver {
  durableResponseLostCount(executionId: string): number;
  repeatCount(executionId: string): number;
}

function createDispatchDecisionObserver(): DispatchDecisionObserver {
  const errorSpy = vi.spyOn(logger, "error");
  const warnSpy = vi.spyOn(logger, "warn");
  return {
    durableResponseLostCount(executionId: string): number {
      return errorSpy.mock.calls.filter(
        ([record, message]) => durableResponseLostExecutionId(record, message) === executionId,
      ).length;
    },
    repeatCount(executionId: string): number {
      return warnSpy.mock.calls.filter(
        ([record, message]) => dispatchRepeatExecutionId(record, message) === executionId,
      ).length;
    },
  };
}

function promptSendsForExecution(hub: HubHarness, executionId: string) {
  return hub.promptSendRequests().filter((request) => request.messageId === executionId);
}

async function assertPostSendAckLossDidNotRepeat(
  hub: HubHarness,
  observer: DispatchDecisionObserver,
  executionId: string,
): Promise<void> {
  const responseLostCount = observer.durableResponseLostCount(executionId);
  assert.equal(
    responseLostCount,
    1,
    `durableDispatchResponseLost: expected 1 DaemonResponseLostError settlement for ${executionId}, observed ${responseLostCount}`,
  );
  const repeatCount = observer.repeatCount(executionId);
  assert.equal(
    repeatCount,
    0,
    `dispatchRepeats: expected 0 repeat warnings for ${executionId}, observed ${repeatCount}`,
  );
  const promptSends = promptSendsForExecution(hub, executionId);
  assert.equal(
    promptSends.length,
    1,
    `promptSendRequests: expected 1 prompt send for ${executionId}, observed ${promptSends.length}`,
  );
  const execution = await hub.execution(executionId);
  assert.equal(execution.status, "spawning");
}

async function waitForPostSendResponseLostWithoutRepeat(
  hub: HubHarness,
  observer: DispatchDecisionObserver,
  executionId: string,
): Promise<void> {
  await vi.waitFor(
    () => {
      const promptCount = promptSendsForExecution(hub, executionId).length;
      if (promptCount > 1) {
        throw new Error(
          `promptSendRequests: unexpected repeated post-send prompt (${promptCount}) for ${executionId}`,
        );
      }
      const repeatCount = observer.repeatCount(executionId);
      if (repeatCount > 0) {
        throw new Error(
          `dispatchRepeats: unexpected retry scheduled (${repeatCount}) after post-send ack loss for ${executionId}`,
        );
      }
      assert.ok(
        observer.durableResponseLostCount(executionId) >= 1,
        `waiting for durable dispatch DaemonResponseLostError settlement for ${executionId}`,
      );
    },
    { timeout: 5_000, interval: 10 },
  );
  await assertPostSendAckLossDidNotRepeat(hub, observer, executionId);
}

/**
 * Isolated real-socket and real-PostgreSQL verification for issue #403 using Hub's disposable
 * `HubHarness` + loopback `TestDaemon` (protocol version `"0.18.1"`).
 *
 * Covered here:
 * - Real loopback HTTP/WebSocket transport (`ws`) + real PostgreSQL + production `createHubApplication`.
 * - Reconnect after known prompt receipt keeps the same run/execution/session/agent/workspace IDs
 *   and produces exactly one terminal result.
 * - Pre-send lost acknowledgement (`create_agent_request` response dropped on open socket) retries
 *   idempotently vs ambiguous post-send lost acknowledgement (`send_agent_message_request` response
 *   dropped on open socket) never repeats the prompt whether the run completes or is stopped,
 *   verified deterministically via the durable dispatch `DaemonResponseLostError` settlement and
 *   retry-decision observer (no fixed sleeps) plus a negative control.
 * - Stop on a controlled run produces one terminal result and admits a successor on the same daemon
 *   (both agent runs and concurrency-capped `scriptLimits.maxPerDaemon = 1` script runs).
 *
 * Explicitly NOT covered by this synthetic daemon suite:
 * - Source-built or live `@getpaseo/server` daemon binaries and daemon-internal `messageId`
 *   deduplication (those require `PASEO_E2E_WORKTREE` + `npm run test:e2e:hub:source`). Checked
 *   by hand on 2026-12-25 against a live 0.22.4 daemon: a Hub restart mid-turn showed one prompt.
 */
describe("isolated test daemon reconnect, ack-loss boundaries, and Stop", () => {
  let postgres: StartedPostgreSqlContainer;
  let hub: HubHarness;
  let observer: DispatchDecisionObserver;

  beforeAll(async () => {
    postgres = await testPostgresContainer({ asyncCommit: true }).start();
  }, 120_000);

  afterAll(async () => {
    await postgres?.stop();
  }, 120_000);

  beforeEach(async () => {
    observer = createDispatchDecisionObserver();
    hub = await HubHarness.start(postgres);
  }, 120_000);

  afterEach(async () => {
    await hub?.stop();
    vi.restoreAllMocks();
  }, 120_000);

  it("keeps the same run, agent, and workspace across reconnect after prompt receipt and produces one terminal result", async () => {
    const daemonId = await hub.connectDaemon();
    await vi.waitFor(async () => {
      assert.equal((await hub.daemon(daemonId)).daemonVersion, "0.18.1");
    });

    const { execution } = await hub.handoff();
    await hub.waitForRecoveredExecution(execution.id, "running");

    const beforeExecution = await hub.execution(execution.id);
    const triggerRunId = await hub.triggerRunIdForExecution(execution.id);
    assert.ok(beforeExecution.agentSessionId);
    assert.ok(beforeExecution.daemonAgentId);
    const beforeSession = await hub.agentSession(beforeExecution.agentSessionId);
    assert.ok(beforeSession.workspaceId);

    const expectedIdentity = {
      triggerRunId,
      workflowStepRunId: beforeExecution.workflowStepRunId,
      executionId: beforeExecution.id,
      agentSessionId: beforeExecution.agentSessionId,
      daemonAgentId: beforeExecution.daemonAgentId,
      workspaceId: beforeSession.workspaceId,
    };

    assert.equal(hub.createdAgentRequestCount(), 1);
    assert.equal(hub.createdAgentCount(), 1);
    assert.deepEqual(
      hub.promptSendRequests().map(({ agentId, messageId }) => ({ agentId, messageId })),
      [{ agentId: expectedIdentity.daemonAgentId, messageId: expectedIdentity.executionId }],
    );

    await hub.disconnectDaemon();
    await vi.waitFor(async () => {
      assert.equal((await hub.daemon(daemonId)).presence, "offline");
    });

    await hub.reconnectDaemon();
    assert.equal((await hub.daemon(daemonId)).presence, "connected");
    await hub.waitForTimelineSubscription(expectedIdentity.daemonAgentId);

    const afterReconnectExecution = await hub.execution(execution.id);
    const afterReconnectRunId = await hub.triggerRunIdForExecution(execution.id);
    assert.ok(afterReconnectExecution.agentSessionId);
    const afterReconnectSession = await hub.agentSession(afterReconnectExecution.agentSessionId);

    assert.equal(hub.createdAgentRequestCount(), 1);
    assert.equal(hub.createdAgentCount(), 1);
    assert.deepEqual(
      {
        triggerRunId: afterReconnectRunId,
        workflowStepRunId: afterReconnectExecution.workflowStepRunId,
        executionId: afterReconnectExecution.id,
        agentSessionId: afterReconnectExecution.agentSessionId,
        daemonAgentId: afterReconnectExecution.daemonAgentId,
        workspaceId: afterReconnectSession.workspaceId,
      },
      expectedIdentity,
    );
    // Reconnect recovery re-subscribes timeline observation and re-issues
    // `send_agent_message_request` for the same daemon agent with the exact same idempotency
    // `messageId === executionId` (never creating a second agent or workspace). Real daemon
    // deduplication of that repeated `messageId` requires a real `@getpaseo/server` E2E run.
    await hub.waitForPromptSendRequests(2);
    assert.deepEqual(
      hub.promptSendRequests().map(({ agentId, messageId }) => ({ agentId, messageId })),
      [
        { agentId: expectedIdentity.daemonAgentId, messageId: expectedIdentity.executionId },
        { agentId: expectedIdentity.daemonAgentId, messageId: expectedIdentity.executionId },
      ],
    );

    const firstCompletion = await hub.completeExecution(execution.id);
    await hub.drainWorkflowOutbox();
    const duplicateCompletion = await hub.completeExecution(execution.id);

    assert.equal(firstCompletion, 200);
    assert.equal(duplicateCompletion, 409);
    assert.deepEqual(await hub.workflowExecutionState(execution.id), {
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      stepOutput: { status: "succeeded" },
      stepFailure: null,
      runStatus: "succeeded",
      runFailure: null,
    });
    assert.equal(hub.terminalHookCount(), 1);
    assert.equal(hub.failureHookCount(), 0);
  });

  it("retries a pre-send lost create acknowledgement on the live socket without duplicating agent or prompt", async () => {
    await hub.connectDaemon();
    hub.dropNextCreateAcknowledgements(1);

    const { execution } = await hub.handoff({ startupTimeoutMs: 150 });
    await hub.waitForRecoveredExecution(execution.id, "running");

    const running = await hub.execution(execution.id);
    assert.ok(running.daemonAgentId);
    const idempotencyKeys = hub.createRequestIdempotencyKeys();
    assert.equal(observer.repeatCount(execution.id), 1);
    assert.equal(observer.durableResponseLostCount(execution.id), 0);
    assert.equal(hub.createdAgentRequestCount(), 2);
    assert.equal(idempotencyKeys.length, 2);
    assert.equal(idempotencyKeys[0], idempotencyKeys[1]);
    assert.equal(hub.createdAgentCount(), 1);
    assert.deepEqual(
      hub.promptSendRequests().map(({ agentId, messageId }) => ({ agentId, messageId })),
      [{ agentId: running.daemonAgentId, messageId: execution.id }],
    );

    const firstCompletion = await hub.completeExecution(execution.id);
    await hub.drainWorkflowOutbox();
    const duplicateCompletion = await hub.completeExecution(execution.id);

    assert.equal(firstCompletion, 200);
    assert.equal(duplicateCompletion, 409);
    assert.deepEqual(await hub.workflowExecutionState(execution.id), {
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      stepOutput: { status: "succeeded" },
      stepFailure: null,
      runStatus: "succeeded",
      runFailure: null,
    });
    assert.equal(hub.terminalHookCount(), 1);
  });

  it("never repeats a prompt after an ambiguous post-send ack loss when the run finishes", async () => {
    await hub.connectDaemon();
    hub.dropNextPromptAcknowledgements(1);

    const { execution } = await hub.handoff({ startupTimeoutMs: 150 });
    await hub.waitForPromptSendRequests(1);
    await waitForPostSendResponseLostWithoutRepeat(hub, observer, execution.id);

    assert.equal(hub.createdAgentRequestCount(), 1);
    assert.equal(hub.createdAgentCount(), 1);

    const firstCompletion = await hub.completeExecution(execution.id);
    await hub.drainWorkflowOutbox();
    const duplicateCompletion = await hub.completeExecution(execution.id);

    assert.equal(firstCompletion, 200);
    assert.equal(duplicateCompletion, 409);
    assert.equal(hub.promptSendRequests().length, 1);
    assert.equal(observer.repeatCount(execution.id), 0);
    assert.deepEqual(await hub.workflowExecutionState(execution.id), {
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      stepOutput: { status: "succeeded" },
      stepFailure: null,
      runStatus: "succeeded",
      runFailure: null,
    });
    assert.equal(hub.terminalHookCount(), 1);
  });

  it("never repeats a prompt after an ambiguous post-send ack loss when the run cannot finish", async () => {
    await hub.connectDaemon();
    hub.dropNextPromptAcknowledgements(1);

    const { execution } = await hub.handoff({ startupTimeoutMs: 150 });
    const triggerRunId = await hub.triggerRunIdForExecution(execution.id);
    await hub.waitForPromptSendRequests(1);
    await waitForPostSendResponseLostWithoutRepeat(hub, observer, execution.id);

    const stopped = await hub.stopRun(triggerRunId);
    assert.deepEqual(stopped, {
      status: "stopped",
      runId: triggerRunId,
      runStatus: "canceled",
      cleanupState: "confirmed",
    });

    const lateCompletion = await hub.completeExecution(execution.id);
    assert.equal(lateCompletion, 409);
    assert.equal(hub.promptSendRequests().length, 1);
    assert.equal(observer.repeatCount(execution.id), 0);
    assert.equal(hub.createdAgentRequestCount(), 1);
    assert.equal(isCanceledExecution(await hub.execution(execution.id)), true);
    assert.deepEqual(await hub.workflowExecutionState(execution.id), {
      executionStatus: "failed",
      stepStatus: "canceled",
      stepOutput: null,
      stepFailure: null,
      runStatus: "canceled",
      runFailure: null,
    });
    assert.equal(hub.terminalHookCount(), 1);
  });

  it("negative control: fails the post-send no-repeat check before timeout settles or when a duplicate prompt is sent on the live socket", async () => {
    const daemonId = await hub.connectDaemon();
    hub.dropNextPromptAcknowledgements(1);

    const { execution } = await hub.handoff({ startupTimeoutMs: 150 });
    await hub.waitForPromptSendRequests(1);
    await waitForPostSendResponseLostWithoutRepeat(hub, observer, execution.id);

    const firstPrompt = hub
      .promptSendRequests()
      .find((request) => request.messageId === execution.id);
    assert.ok(firstPrompt);
    await hub.sendPromptOnLiveDaemonSocket(
      daemonId,
      firstPrompt.agentId,
      execution.id,
      "deliberate duplicate post-send prompt",
    );

    assert.equal(promptSendsForExecution(hub, execution.id).length, 2);
    await assert.rejects(
      () => assertPostSendAckLossDidNotRepeat(hub, observer, execution.id),
      /promptSendRequests/,
    );

    // Also prove the assertion rejects before the prompt timeout/retry decision has settled,
    // so a delayed runner cannot pass prematurely before the decision runs.
    hub.dropNextPromptAcknowledgements(1);
    const pending = await hub.handoff({ startupTimeoutMs: 10_000 });
    await vi.waitFor(() => {
      assert.equal(promptSendsForExecution(hub, pending.execution.id).length, 1);
    });
    await assert.rejects(
      () => assertPostSendAckLossDidNotRepeat(hub, observer, pending.execution.id),
      /durableDispatchResponseLost/,
    );
  });

  it("stops a controlled agent run over WebSocket with one terminal result and admits a successor on the same daemon", async () => {
    await hub.connectDaemon();

    const first = await hub.handoff();
    const firstRunId = await hub.triggerRunIdForExecution(first.execution.id);
    await hub.waitForRecoveredExecution(first.execution.id, "running");

    const stopped = await hub.stopRun(firstRunId);
    assert.deepEqual(stopped, {
      status: "stopped",
      runId: firstRunId,
      runStatus: "canceled",
      cleanupState: "confirmed",
    });
    const repeatedStop = await hub.stopRun(firstRunId);
    assert.deepEqual(repeatedStop, {
      status: "stopped",
      runId: firstRunId,
      runStatus: "canceled",
      cleanupState: "confirmed",
    });
    assert.deepEqual(hub.controlActions(), ["interrupt"]);
    assert.equal(await hub.completeExecution(first.execution.id), 409);
    assert.equal(hub.terminalHookCount(), 1);

    const successor = await hub.handoff();
    await hub.waitForRecoveredExecution(successor.execution.id, "running");
    assert.equal(await hub.completeExecution(successor.execution.id), 200);
    await hub.drainWorkflowOutbox();

    assert.deepEqual(await hub.workflowExecutionState(successor.execution.id), {
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      stepOutput: { status: "succeeded" },
      stepFailure: null,
      runStatus: "succeeded",
      runFailure: null,
    });
    assert.equal(hub.terminalHookCount(), 2);
  });

  it("stops a controlled script run on a maxPerDaemon=1 constrained daemon and admits the queued successor", async () => {
    await hub.stop();
    hub = await HubHarness.start(postgres, {
      scriptLimits: { maxPerDaemon: 1, maxPerTrigger: 50 },
    });

    await hub.connectDaemon(undefined, ["hub.execute", "workspace.read", "workspace.write"]);
    const installed = await hub.installConfiguration({
      yaml: hub.scriptConfigurationYaml("deploy"),
    });
    assert.equal(installed.status, 201);

    const first = await hub.dispatchManualRunAsOwner({
      trigger: "deploy",
      deliveryKey: "constrained-stop-1",
    });
    assert.equal(first.status, "dispatched");
    const firstRunId = first.triggerRunId;
    await hub.drainWorkflowOutbox();
    await hub.waitForCreatedTerminals(1);

    const firstTerminal = hub.createdTerminals()[0];
    assert.ok(firstTerminal);
    assert.equal((await hub.workflowStepForRun(firstRunId)).status, "running");

    // Enqueue successor while the daemon's single script slot is held by the first run.
    const successor = await hub.dispatchManualRunAsOwner({
      trigger: "deploy",
      deliveryKey: "constrained-stop-2",
    });
    assert.equal(successor.status, "dispatched");
    const successorRunId = successor.triggerRunId;
    await hub.drainWorkflowOutbox();

    assert.equal(hub.createdTerminals().length, 1);
    assert.equal((await hub.workflowStepForRun(successorRunId)).status, "pending");

    // Stop the first run: Hub cancels it in Postgres and kills its terminal over WebSocket.
    const stopped = await hub.stopRun(firstRunId);
    assert.deepEqual(stopped, {
      status: "stopped",
      runId: firstRunId,
      runStatus: "canceled",
      cleanupState: "confirmed",
    });
    await hub.waitForKilledTerminals(1);
    assert.deepEqual(hub.killedTerminalIds(), [firstTerminal.id]);
    assert.equal((await hub.triggerRun(firstRunId)).status, "canceled");
    assert.equal((await hub.workflowStepForRun(firstRunId)).status, "canceled");

    const repeatedStop = await hub.stopRun(firstRunId);
    assert.deepEqual(repeatedStop, {
      status: "stopped",
      runId: firstRunId,
      runStatus: "canceled",
      cleanupState: "confirmed",
    });
    assert.equal(hub.killedTerminalIds().length, 1);

    // Advance past ScriptStepRuntime's CAP_RETRY_MS (2000ms) and drain outbox so the freed slot
    // admits the queued successor on the same daemon.
    await hub.advanceClockBy(2_500);
    await hub.drainWorkflowOutbox();
    await hub.waitForCreatedTerminals(2);

    const secondTerminal = hub.createdTerminals()[1];
    assert.ok(secondTerminal);
    assert.equal((await hub.workflowStepForRun(successorRunId)).status, "running");

    hub.completeTerminal(secondTerminal.id, 0);
    await vi.waitFor(
      async () => {
        await hub.drainWorkflowOutbox();
        assert.equal((await hub.triggerRun(successorRunId)).status, "succeeded");
      },
      { timeout: 10_000 },
    );
    assert.equal((await hub.workflowStepForRun(successorRunId)).status, "succeeded");
    assert.equal((await hub.triggerRun(firstRunId)).status, "canceled");
  });
});
