import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import type { Database } from "../../db/types.js";
import { deriveAgentExecutionCompletionToken } from "../../agent-executions/completion-token.js";
import { OutputExecutorRegistry } from "../../execution-capabilities/outputs.js";
import { createExecutionCapabilityServer } from "../../execution-capabilities/server.js";
import type { FinishCallRegistry } from "../../execution-capabilities/finish-calls.js";
import { MAX_TURN_END_OUTPUT_CHARS, TURN_END_COMPLETION, TURN_END_SETTLE_MS } from "../turn-end.js";
import { IDLE_TIMEOUT_MS, turnEndFixture, type TurnEndFixtureOptions } from "./turn-end-fixture.js";

export interface TurnEndDatabase {
  database: Database;
  organizationId: string;
}

const SETTLED = TURN_END_SETTLE_MS + 1;

function resultField(result: unknown, key: string): unknown {
  return typeof result === "object" && result !== null ? Reflect.get(result, key) : undefined;
}

/** Ends one finish call the way the MCP handler does. */
function lifecycleResolve(
  fixture: { lifecycle: { finishCalls: FinishCallRegistry } },
  executionId: string,
  outcome: "completed" | "failed",
): void {
  fixture.lifecycle.finishCalls.resolve(executionId, outcome);
}

/** How many of the spied completion calls actually changed the execution. */
async function transitionedCount(results: ReadonlyArray<{ value: unknown }>): Promise<number> {
  let count = 0;
  for (const { value } of results) {
    const outcome = await value;
    if (typeof outcome === "object" && outcome !== null && Reflect.get(outcome, "transitioned")) {
      count += 1;
    }
  }
  return count;
}

/** The same scenarios run against every database implementation the engine can use. */
export function registerTurnEndScenarios(openDatabase: () => Promise<TurnEndDatabase>): void {
  async function open(options: Partial<TurnEndFixtureOptions> = {}) {
    const { database, organizationId } = await openDatabase();
    return turnEndFixture({ database, organizationId, ...options });
  }

  describe.each([
    { owner: "workflow step", workflow: true },
    { owner: "single execution", workflow: false },
  ])("complete on turn end for a $owner", ({ workflow }) => {
    registerOptionAndCompletion(open, workflow);
    registerEmptyAndLongOutput(open, workflow);
    registerClosingTextAndArchive(open, workflow);
    registerActiveTurns(open, workflow);
    registerFailedTurns(open, workflow);
    registerNewTurnDuringSettle(open, workflow);
    registerDaemonStatusChecks(open, workflow);
    registerEarlyTurnEnd(open, workflow);
    registerFinishCallScenarios(open, workflow);
    registerFinishOwnershipScenarios(open, workflow);
    registerNormalizedOutput(open, workflow);
    registerStopDuringStatusCheck(open, workflow);
    registerOutputContractsAndQueuedPrompts(open, workflow);
    registerExplicitFinishScenarios(open, workflow);
  });
}

type OpenFixture = (options?: Partial<TurnEndFixtureOptions>) => ReturnType<typeof turnEndFixture>;

function registerOptionAndCompletion(open: OpenFixture, workflow: boolean): void {
  it("keeps today's failure when the option is off", async () => {
    const fixture = await open({ workflow });
    try {
      const { execution, step } = await fixture.dispatch();
      await fixture.endTurn("ok");
      await fixture.clock.advance(IDLE_TIMEOUT_MS - 1_000);
      assert.equal((await fixture.execution(execution.id)).status, "running");
      await fixture.clock.advance(2_000);

      const failed = await fixture.execution(execution.id);
      assert.equal(failed.status, "failed");
      assert.deepEqual(failed.result, {
        status: "failed",
        reason: workflow ? "step_idle_timeout" : "idle_timeout",
        // A step's deadline is settled by the database, which keeps only the reason.
        ...(workflow ? {} : { report: "ok" }),
      });
      if (step !== undefined) {
        const stepRun = await fixture.database.findWorkflowStepRunById(step.id);
        assert.equal(stepRun?.status, "timed_out");
        assert.equal(stepRun?.failureReason, "step_idle_timeout");
      }
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("completes a settled finished turn and records that it was inferred", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution, step } = await fixture.dispatch();
      await fixture.endTurn("All done, the branch is pushed.");
      await fixture.clock.advance(TURN_END_SETTLE_MS - 1);
      assert.equal((await fixture.execution(execution.id)).status, "running");
      await fixture.clock.advance(2);

      const done = await fixture.execution(execution.id);
      const expected = {
        status: "succeeded",
        completion: TURN_END_COMPLETION,
        output: "All done, the branch is pushed.",
      };
      assert.equal(done.status, "succeeded");
      assert.equal(done.completedByAgentAt, null);
      assert.deepEqual(done.result, expected);
      if (step !== undefined) {
        const stepRun = await fixture.database.findWorkflowStepRunById(step.id);
        assert.equal(stepRun?.status, "succeeded");
        assert.deepEqual(stepRun?.output, expected);
      }
      // The idle deadline that would have failed the run no longer applies.
      await fixture.clock.advance(IDLE_TIMEOUT_MS);
      assert.equal((await fixture.execution(execution.id)).status, "succeeded");
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerEmptyAndLongOutput(open: OpenFixture, workflow: boolean): void {
  it("invents no output when the agent said nothing", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution } = await fixture.dispatch();
      await fixture.endTurn();
      await fixture.clock.advance(SETTLED);

      const done = await fixture.execution(execution.id);
      assert.deepEqual(done.result, { status: "succeeded", completion: TURN_END_COMPLETION });
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("cuts a long closing text without splitting a surrogate pair", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution, step } = await fixture.dispatch();
      // The emoji straddles the cut, so a plain slice would leave a lone high surrogate.
      await fixture.endTurn(`${"x".repeat(MAX_TURN_END_OUTPUT_CHARS - 1)}\u{1F600}`);
      await fixture.clock.advance(SETTLED);

      const done = await fixture.execution(execution.id);
      assert.equal(done.status, "succeeded");
      assert.equal(resultField(done.result, "output"), "x".repeat(MAX_TURN_END_OUTPUT_CHARS - 1));
      assert.equal(resultField(done.result, "outputTruncated"), true);
      if (step !== undefined) {
        assert.equal(
          (await fixture.database.findWorkflowStepRunById(step.id))?.status,
          "succeeded",
        );
      }
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerClosingTextAndArchive(open: OpenFixture, workflow: boolean): void {
  it("uses only the closing text, not what was said before the last tool call", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution } = await fixture.dispatch();
      fixture.state.status = "running";
      await fixture.deliver(fixture.events.turnStarted());
      await fixture.deliver(fixture.events.text("Let me check."));
      await fixture.deliver(fixture.events.toolCall("Bash", "completed"));
      await fixture.deliver(fixture.events.text("Fixed ", "message-2"));
      await fixture.deliver(fixture.events.text("it.", "message-2"));
      fixture.state.status = "idle";
      await fixture.deliver(fixture.events.turnCompleted());
      await fixture.clock.advance(SETTLED);

      assert.equal(
        resultField((await fixture.execution(execution.id)).result, "output"),
        "Fixed it.",
      );
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("archives the workspace after an inferred completion when auto_archive is on", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true, autoArchive: true });
    try {
      const { execution } = await fixture.dispatch();
      await fixture.endTurn("ok");
      await fixture.clock.advance(SETTLED);

      assert.equal((await fixture.execution(execution.id)).status, "succeeded");
      assert.deepEqual(fixture.controls, ["archive"]);
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerActiveTurns(open: OpenFixture, workflow: boolean): void {
  it("does not complete a turn that is still running", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution } = await fixture.dispatch();
      fixture.state.status = "running";
      await fixture.deliver(fixture.events.turnStarted());
      await fixture.deliver(fixture.events.status("running"));
      await fixture.deliver(fixture.events.toolCall("Bash", "running"));
      await fixture.clock.advance(10 * TURN_END_SETTLE_MS);

      assert.equal((await fixture.execution(execution.id)).status, "running");
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("does not complete while the agent waits for a permission", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution } = await fixture.dispatch();
      fixture.state.status = "running";
      await fixture.deliver(fixture.events.turnStarted());
      await fixture.deliver(fixture.events.permissionRequested());
      await fixture.deliver(fixture.events.status("idle"));
      await fixture.clock.advance(10 * TURN_END_SETTLE_MS);

      assert.equal((await fixture.execution(execution.id)).status, "running");
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerFailedTurns(open: OpenFixture, workflow: boolean): void {
  it.each([
    ["errored", "turnFailed"],
    ["canceled", "turnCanceled"],
  ] as const)("does not complete a turn that %s", async (_label, event) => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution } = await fixture.dispatch();
      fixture.state.status = "running";
      await fixture.deliver(fixture.events.turnStarted());
      await fixture.deliver(fixture.events.text("partial"));
      fixture.state.status = "idle";
      await fixture.deliver(fixture.events[event]());
      await fixture.deliver(fixture.events.status("idle"));
      await fixture.clock.advance(10 * TURN_END_SETTLE_MS);

      assert.equal((await fixture.execution(execution.id)).status, "running");
      await fixture.clock.advance(IDLE_TIMEOUT_MS);
      assert.equal((await fixture.execution(execution.id)).status, "failed");
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("does not complete when the agent errored after the turn ended", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution } = await fixture.dispatch();
      await fixture.endTurn("ok");
      await fixture.deliver(fixture.events.status("error"));
      await fixture.clock.advance(SETTLED);

      const failed = await fixture.execution(execution.id);
      assert.equal(failed.status, "failed");
      assert.deepEqual(failed.result, {
        status: "failed",
        reason: "agent_interrupted",
        report: "ok",
      });
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerNewTurnDuringSettle(open: OpenFixture, workflow: boolean): void {
  it("drops the pending completion when the agent starts another turn in the settle window", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution } = await fixture.dispatch();
      await fixture.endTurn("first");
      await fixture.clock.advance(TURN_END_SETTLE_MS - 500);
      fixture.state.status = "running";
      await fixture.deliver(fixture.events.turnStarted());
      await fixture.clock.advance(10 * TURN_END_SETTLE_MS);
      assert.equal((await fixture.execution(execution.id)).status, "running");

      await fixture.deliver(fixture.events.text("second"));
      fixture.state.status = "idle";
      await fixture.deliver(fixture.events.turnCompleted());
      await fixture.clock.advance(SETTLED);

      const done = await fixture.execution(execution.id);
      assert.equal(done.status, "succeeded");
      assert.equal(resultField(done.result, "output"), "second");
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerDaemonStatusChecks(open: OpenFixture, workflow: boolean): void {
  it("re-checks the daemon and skips a completion when the agent is not idle", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution } = await fixture.dispatch();
      await fixture.endTurn("ok");
      fixture.state.status = "running";
      await fixture.clock.advance(SETTLED);
      assert.equal((await fixture.execution(execution.id)).status, "running");
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("skips a completion when the daemon cannot say whether the agent is idle", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution } = await fixture.dispatch();
      await fixture.endTurn("ok");
      fixture.state.statusFails = true;
      await fixture.clock.advance(SETTLED);
      assert.equal((await fixture.execution(execution.id)).status, "running");
      assert.equal(
        fixture.failures
          .records()
          .filter((record) => record["operation"] === "daemon.execution.turn-end.status").length,
        1,
      );
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerEarlyTurnEnd(open: OpenFixture, workflow: boolean): void {
  it("ignores a turn end that was reported before the prompt was sent", async () => {
    const fixture = await open({
      workflow,
      completeOnTurnEnd: true,
      duringSubscribe: (emit) => {
        emit({
          type: "agent_stream",
          agentId: "agent-turn-end",
          event: { type: "turn_completed", provider: "claude" },
          timestamp: new Date().toISOString(),
        });
      },
    });
    try {
      const { execution } = await fixture.dispatch();
      await fixture.flush();
      await fixture.clock.advance(10 * TURN_END_SETTLE_MS);
      assert.equal((await fixture.execution(execution.id)).status, "running");
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerFinishCallScenarios(open: OpenFixture, workflow: boolean): void {
  describe.each([
    { shape: "a new agent", continuationKey: undefined },
    { shape: "a continued conversation", continuationKey: "conversation-finish" },
  ])("finish_execution calls on $shape", ({ continuationKey }) => {
    const finishOptions = () => ({
      workflow,
      completeOnTurnEnd: true,
      ...(continuationKey === undefined ? {} : { continuationKey }),
    });

    registerFinishCallOutcomes(open, finishOptions);
    registerExplicitFinishWhileRunning(open, finishOptions);
  });
}

function registerFinishCallOutcomes(
  open: OpenFixture,
  finishOptions: () => Partial<TurnEndFixtureOptions>,
): void {
  it.each(["running", "completed"] as const)(
    "does not complete while a finish_execution call is %s",
    async (status) => {
      const fixture = await open(finishOptions());
      try {
        const { execution } = await fixture.dispatch();
        fixture.state.status = "running";
        await fixture.deliver(fixture.events.turnStarted());
        await fixture.finishCall(execution.id, status);
        fixture.state.status = "idle";
        await fixture.deliver(fixture.events.turnCompleted());
        await fixture.deliver(fixture.events.status("idle"));
        await fixture.clock.advance(10 * TURN_END_SETTLE_MS);
        assert.equal((await fixture.execution(execution.id)).status, "running");
      } finally {
        await fixture.lifecycle.stop();
      }
    },
  );

  it.each(["failed"] as const)(
    "completes after a finish_execution call that %s",
    async (status) => {
      const fixture = await open(finishOptions());
      try {
        const { execution } = await fixture.dispatch();
        fixture.state.status = "running";
        await fixture.deliver(fixture.events.turnStarted());
        await fixture.finishCall(execution.id, status);
        await fixture.deliver(fixture.events.text("could not finish"));
        fixture.state.status = "idle";
        await fixture.deliver(fixture.events.turnCompleted());
        await fixture.deliver(fixture.events.status("idle"));
        await fixture.clock.advance(SETTLED);
        assert.equal((await fixture.execution(execution.id)).status, "succeeded");
      } finally {
        await fixture.lifecycle.stop();
      }
    },
  );
}

function registerExplicitFinishWhileRunning(
  open: OpenFixture,
  finishOptions: () => Partial<TurnEndFixtureOptions>,
): void {
  it("lets the explicit finish win while its call is running", async () => {
    const fixture = await open(finishOptions());
    try {
      const { execution } = await fixture.dispatch();
      fixture.state.status = "running";
      await fixture.deliver(fixture.events.turnStarted());
      await fixture.finishCall(execution.id, "running");
      fixture.state.status = "idle";
      await fixture.deliver(fixture.events.turnCompleted());
      await fixture.deliver(fixture.events.status("idle"));
      await fixture.clock.advance(SETTLED);
      assert.equal((await fixture.execution(execution.id)).status, "running");

      await fixture.lifecycle.completeAgentExecutionFromCallback({
        executionId: execution.id,
        token: deriveAgentExecutionCompletionToken("test-secret", execution.id),
      });
      const done = await fixture.execution(execution.id);
      assert.equal(done.status, "succeeded");
      assert.notEqual(done.completedByAgentAt, null);
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerFinishOwnershipScenarios(open: OpenFixture, workflow: boolean): void {
  describe("finish calls are owned by the execution that made them", () => {
    const options = { workflow, completeOnTurnEnd: true, continuationKey: "shared-session" };
    registerSharedSessionOutcomes(open, options);
    registerOverlappingFinishCalls(open, options);
    registerFinishAfterInference(open, workflow);
    registerFinishRegistryRelease(open, options);
  });
}

const token = (executionId: string) =>
  deriveAgentExecutionCompletionToken("test-secret", executionId);

/** The shared agent ends its turn after saying `said`. */
async function sharedTurn(fixture: Awaited<ReturnType<OpenFixture>>, said: string) {
  fixture.state.status = "running";
  await fixture.deliver(fixture.events.turnStarted());
  await fixture.deliver(fixture.events.text(said));
  fixture.state.status = "idle";
  await fixture.deliver(fixture.events.turnCompleted());
  await fixture.deliver(fixture.events.status("idle"));
}

function registerSharedSessionOutcomes(
  open: OpenFixture,
  options: Partial<TurnEndFixtureOptions>,
): void {
  it("completes B by inference after A finished explicitly on the same session", async () => {
    const fixture = await open(options);
    try {
      const a = await fixture.dispatch();
      const b = await fixture.dispatch();
      await fixture.finishCall(a.execution.id, "completed");
      await fixture.lifecycle.completeAgentExecutionFromCallback({
        executionId: a.execution.id,
        token: token(a.execution.id),
      });
      assert.equal((await fixture.execution(a.execution.id)).status, "succeeded");
      assert.equal(fixture.lifecycle.finishCalls.ownsOutcome(a.execution.id), false);

      await sharedTurn(fixture, "B is done");
      await fixture.clock.advance(SETTLED);

      const done = await fixture.execution(b.execution.id);
      assert.equal(done.status, "succeeded");
      assert.equal(resultField(done.result, "completion"), TURN_END_COMPLETION);
      assert.equal(resultField(done.result, "output"), "B is done");
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("blocks B on its own running finish call and not on A's failed one", async () => {
    const fixture = await open(options);
    try {
      const a = await fixture.dispatch();
      const b = await fixture.dispatch();
      await fixture.finishCall(a.execution.id, "failed");
      await fixture.finishCall(b.execution.id, "running");
      assert.equal(fixture.lifecycle.finishCalls.ownsOutcome(a.execution.id), false);
      assert.equal(fixture.lifecycle.finishCalls.ownsOutcome(b.execution.id), true);

      // A explicitly finishes while B's own call is still running.
      await fixture.lifecycle.completeAgentExecutionFromCallback({
        executionId: a.execution.id,
        token: token(a.execution.id),
      });
      await sharedTurn(fixture, "B says something");
      await fixture.clock.advance(10 * TURN_END_SETTLE_MS);
      assert.equal((await fixture.execution(b.execution.id)).status, "running");
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerOverlappingFinishCalls(
  open: OpenFixture,
  options: Partial<TurnEndFixtureOptions>,
): void {
  it("blocks while one of two overlapping finish calls on an execution is still running", async () => {
    const fixture = await open(options);
    try {
      const a = await fixture.dispatch();
      await fixture.finishCall(a.execution.id, "running");
      await fixture.finishCall(a.execution.id, "running");
      lifecycleResolve(fixture, a.execution.id, "failed");
      await sharedTurn(fixture, "ok");
      await fixture.clock.advance(10 * TURN_END_SETTLE_MS);
      assert.equal((await fixture.execution(a.execution.id)).status, "running");

      lifecycleResolve(fixture, a.execution.id, "failed");
      await sharedTurn(fixture, "ok again");
      await fixture.clock.advance(SETTLED);
      assert.equal((await fixture.execution(a.execution.id)).status, "succeeded");
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("does not block on a finish call that failed with nothing else running", async () => {
    const fixture = await open(options);
    try {
      const a = await fixture.dispatch();
      await fixture.finishCall(a.execution.id, "failed");
      await sharedTurn(fixture, "could not finish");
      await fixture.clock.advance(SETTLED);
      assert.equal((await fixture.execution(a.execution.id)).status, "succeeded");
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerFinishRegistryRelease(
  open: OpenFixture,
  options: Partial<TurnEndFixtureOptions>,
): void {
  it.each(["inference", "explicit finish", "failure"])(
    "frees the registry entry when the execution ends by %s",
    async (ending) => {
      const fixture = await open(options);
      try {
        const a = await fixture.dispatch();
        await fixture.finishCall(a.execution.id, "running");
        if (ending === "inference") {
          lifecycleResolve(fixture, a.execution.id, "failed");
          await sharedTurn(fixture, "ok");
          await fixture.clock.advance(SETTLED);
        } else if (ending === "explicit finish") {
          await fixture.lifecycle.completeAgentExecutionFromCallback({
            executionId: a.execution.id,
            token: token(a.execution.id),
          });
          lifecycleResolve(fixture, a.execution.id, "completed");
        } else {
          fixture.state.status = "running";
          await fixture.deliver(fixture.events.status("error"));
        }
        assert.notEqual((await fixture.execution(a.execution.id)).status, "running");
        assert.equal(fixture.lifecycle.finishCalls.size, 0);
      } finally {
        await fixture.lifecycle.stop();
      }
    },
  );
}

function registerFinishAfterInference(open: OpenFixture, workflow: boolean): void {
  it("frees the registry entry of a finish call that reaches the handler after inference completed", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution } = await fixture.dispatch();
      const server = createExecutionCapabilityServer({
        database: fixture.database,
        outputs: new OutputExecutorRegistry(),
        finishCalls: fixture.lifecycle.finishCalls,
        completeExecution: (input) =>
          fixture.lifecycle.completeAgentExecutionFromCallback(input, { deferHubAction: true }),
      });
      // The handler has authenticated the request and found the execution live, then waits
      // for the body, which is how a delayed request looks to it.
      const { held, release } = holdFinishRequest(server, execution.id);
      await fixture.flush();

      await fixture.endTurn("ok");
      await fixture.clock.advance(SETTLED);
      assert.equal((await fixture.execution(execution.id)).status, "succeeded");
      assert.equal(fixture.lifecycle.finishCalls.size, 0);

      release();
      const response = await held;
      await response.text();

      assert.equal(fixture.lifecycle.finishCalls.size, 0);
      assert.equal(fixture.lifecycle.finishCalls.ownsOutcome(execution.id), false);
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function holdFinishRequest(
  server: ReturnType<typeof createExecutionCapabilityServer>,
  executionId: string,
) {
  let release!: () => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      release = () => {
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "finish_execution", arguments: {} },
            }),
          ),
        );
        controller.close();
      };
    },
  });
  const held = server.handle(
    new Request("https://hub.test/agent-executions/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token(executionId)}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body,
      duplex: "half",
    } as RequestInit),
    executionId,
  );
  return { held, release };
}

function registerNormalizedOutput(open: OpenFixture, workflow: boolean): void {
  it.each([
    ["a NUL", "a\u0000b", "ab"],
    ["a lone high surrogate", "a\uD83Db", "a\uFFFDb"],
    ["a lone low surrogate", "a\uDE00b", "a\uFFFDb"],
    ["a pair split across two chunks", "a\uD83D|\uDE00b", "a\u{1F600}b"],
  ])("stores a closing text with %s in a form the database accepts", async (_label, said, kept) => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution, step } = await fixture.dispatch();
      fixture.state.status = "running";
      await fixture.deliver(fixture.events.turnStarted());
      for (const chunk of said.split("|")) await fixture.deliver(fixture.events.text(chunk));
      fixture.state.status = "idle";
      await fixture.deliver(fixture.events.turnCompleted());
      await fixture.deliver(fixture.events.status("idle"));
      await fixture.clock.advance(SETTLED);

      const done = await fixture.execution(execution.id);
      assert.equal(done.status, "succeeded");
      assert.equal(resultField(done.result, "output"), kept);
      if (step !== undefined) {
        assert.equal(
          (await fixture.database.findWorkflowStepRunById(step.id))?.status,
          "succeeded",
        );
      }
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerStopDuringStatusCheck(open: OpenFixture, workflow: boolean): void {
  it("writes nothing when the hub stops while the daemon's status answer is pending", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution } = await fixture.dispatch();
      await fixture.endTurn("ok");
      const writes = vi.spyOn(
        fixture.database,
        workflow ? "completeWorkflowAgentExecution" : "transitionAgentExecution",
      );
      let release!: () => void;
      fixture.state.statusGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const asked = new Promise<void>((resolve) => {
        fixture.state.onStatusRequest = resolve;
      });
      const settling = fixture.clock.advance(SETTLED);
      await asked;

      const stopping = fixture.lifecycle.stop();
      release();
      await Promise.all([settling, stopping]);

      assert.equal(writes.mock.calls.length, 0);
      assert.equal((await fixture.execution(execution.id)).status, "running");
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerOutputContractsAndQueuedPrompts(open: OpenFixture, workflow: boolean): void {
  it("never completes a stored launch intent that skipped compile-time validation and declares a structured or required output", async () => {
    for (const contract of [
      { outputSchema: { type: "object" } },
      { requiredOutput: true },
    ] as const) {
      const fixture = await open({ workflow, completeOnTurnEnd: true, ...contract });
      try {
        const { execution } = await fixture.dispatch();
        await fixture.endTurn("ok");
        await fixture.clock.advance(10 * TURN_END_SETTLE_MS);
        assert.equal((await fixture.execution(execution.id)).status, "running");
      } finally {
        await fixture.lifecycle.stop();
      }
    }
  });

  it("leaves a turn that serves several queued prompts to the idle timeout", async () => {
    const fixture = await open({
      workflow,
      completeOnTurnEnd: true,
      continuationKey: "conversation-1",
    });
    try {
      const first = await fixture.dispatch();
      const second = await fixture.dispatch();
      await fixture.endTurn("answered both");
      await fixture.clock.advance(10 * TURN_END_SETTLE_MS);

      assert.equal((await fixture.execution(first.execution.id)).status, "running");
      assert.equal((await fixture.execution(second.execution.id)).status, "running");
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerExplicitFinishScenarios(open: OpenFixture, workflow: boolean): void {
  describe("against an explicit finish_execution", () => {
    registerExplicitFinishTiming(open, workflow);
    registerConcurrentFinishes(open, workflow);
  });
}

function registerExplicitFinishTiming(open: OpenFixture, workflow: boolean): void {
  it("lets finish_execution win when it lands inside the settle window", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    try {
      const { execution } = await fixture.dispatch();
      await fixture.endTurn("ok");
      await fixture.lifecycle.completeAgentExecutionFromCallback({
        executionId: execution.id,
        token: token(execution.id),
      });
      await fixture.clock.advance(SETTLED);

      const done = await fixture.execution(execution.id);
      assert.equal(done.status, "succeeded");
      assert.notEqual(done.completedByAgentAt, null);
      assert.deepEqual(done.result, { status: "succeeded" });
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("does not complete twice when finish_execution arrives after the inferred completion", async () => {
    const fixture = await open({ workflow, completeOnTurnEnd: true });
    const completions = vi.spyOn(
      fixture.database,
      workflow ? "completeWorkflowAgentExecution" : "transitionAgentExecution",
    );
    try {
      const { execution } = await fixture.dispatch();
      await fixture.endTurn("ok");
      await fixture.clock.advance(SETTLED);
      const inferred = await fixture.execution(execution.id);
      assert.equal(inferred.status, "succeeded");
      const before = completions.mock.calls.length;

      const late = await fixture.lifecycle.completeAgentExecutionFromCallback({
        executionId: execution.id,
        token: token(execution.id),
      });

      assert.equal(late.status, "succeeded");
      assert.equal(completions.mock.calls.length, before, "no second completion is attempted");
      const after = await fixture.execution(execution.id);
      assert.deepEqual(after.result, inferred.result);
      assert.equal(after.completedByAgentAt, null);
      assert.equal(after.completedAt?.getTime(), inferred.completedAt?.getTime());
    } finally {
      await fixture.lifecycle.stop();
    }
  });
}

function registerConcurrentFinishes(open: OpenFixture, workflow: boolean): void {
  it.each(["inferred first", "explicit first"])(
    "commits exactly one completion when both land together (%s)",
    async (order) => {
      const fixture = await open({ workflow, completeOnTurnEnd: true });
      try {
        const { execution } = await fixture.dispatch();
        await fixture.endTurn("ok");
        const completions = vi.spyOn(
          fixture.database,
          workflow ? "completeWorkflowAgentExecution" : "transitionAgentExecution",
        );
        const inferred = fixture.clock.advance(SETTLED);
        const explicit = () =>
          fixture.lifecycle.completeAgentExecutionFromCallback({
            executionId: execution.id,
            token: token(execution.id),
          });
        if (order === "inferred first") await Promise.all([inferred, explicit()]);
        else await Promise.all([explicit(), inferred]);

        const transitioned = await transitionedCount(completions.mock.results);
        assert.equal(transitioned, 1);
        const done = await fixture.execution(execution.id);
        assert.equal(done.status, "succeeded");
        // Whichever won, the stored result matches exactly one of the two writers.
        assert.equal(
          resultField(done.result, "completion") === undefined,
          done.completedByAgentAt !== null,
        );
      } finally {
        await fixture.lifecycle.stop();
      }
    },
  );
}
