import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { NAMED_FAILURE_REASONS } from "../run-timeline/failures.js";
import { compileTriggerDocument } from "../triggers/configuration/index.js";
import { createDurableWorkflowHandler, type DurableWorkflowEngine } from "./engine.js";
import type { OutboundRequest, SendRequest } from "./http-request.js";
import { isRetryable, isTransientFailure, REQUEST_UNREACHABLE_PREFIX } from "./retry-reasons.js";
import { REQUEST_INTERRUPTED_REASON } from "./request-step-reasons.js";
import { NOTIFY_INTERRUPTED_REASON } from "./notify-step-reasons.js";
import { fixture, run, stepsDocument, stepsOf } from "./test-utils/wait-fixture.js";

/** A status to answer with, or the errno code of a socket error. */
type Answer = number | string;

function post(extra = "") {
  return stepsDocument(`  - id: notify
    request:
      method: POST
      url: https://service.example/notify
${extra}`);
}

const retry = (max: number, more = "") => `    retry:
      max: ${String(max)}
${more}`;

async function drain(engine: DurableWorkflowEngine) {
  for (let cycle = 0; cycle < 12; cycle += 1) await engine.processAvailable();
}

async function harness(document: string, answers: readonly Answer[]) {
  const context = await fixture(document);
  const clock = { at: Date.now() };
  const sent: OutboundRequest[] = [];
  const send: SendRequest = async (request) => {
    sent.push(request);
    const answer = answers[Math.min(sent.length - 1, answers.length - 1)] ?? 200;
    if (typeof answer === "string")
      throw Object.assign(new Error(`connect ${answer}`), { code: answer });
    return { status: answer, contentType: "text/plain", body: "ok", truncated: false };
  };
  const start = () =>
    createDurableWorkflowHandler({
      retry: { sleep: async () => undefined, random: () => 0 },
      database: context.database,
      entitlements: context.entitlements,
      providers: [context.provider],
      sendRequest: send,
      now: () => new Date(clock.at),
    });
  const first = start();
  await first.handler(context.trigger);
  await drain(first.engine);
  /** Moves the clock on and lets whatever is due happen. */
  const after = async (ms: number, engine = first.engine) => {
    clock.at += ms;
    await drain(engine);
  };
  return { context, sent, start, after, engine: first.engine };
}

type Harness = Awaited<ReturnType<typeof harness>>;

async function attempts(held: Pick<Harness, "context">) {
  const rows = await held.context.database.repeats.history((await run(held.context)).id);
  return rows.map(
    (row) => `${row.stepId} ${String(row.iteration)}.${String(row.attempt)} ${row.status}`,
  );
}

async function ended(held: Pick<Harness, "context">) {
  const current = await run(held.context);
  return [current.status, current.outcome === "accepted" ? current.failureReason : null];
}

describe("retry of a request step", () => {
  it("tries again after the delay and succeeds", async () => {
    const held = await harness(post(retry(2)), [503, 200]);

    assert.deepEqual(await attempts(held), ["notify 1.1 failed", "notify 1.2 pending"]);
    assert.deepEqual(await ended(held), ["running", null]);
    await held.after(10_000);
    assert.equal(held.sent.length, 1);

    await held.after(25_000);
    assert.equal(held.sent.length, 2);
    assert.deepEqual(await attempts(held), ["notify 1.1 failed", "notify 1.2 succeeded"]);
    assert.deepEqual(await ended(held), ["succeeded", null]);
  });

  it("does not retry an answer which is the service's verdict", async () => {
    const held = await harness(post(retry(2)), [404]);

    assert.deepEqual(await attempts(held), ["notify 1.1 failed"]);
    assert.deepEqual(await ended(held), ["failed", "request returned HTTP 404"]);
  });

  it("retries that answer with on: any", async () => {
    const held = await harness(post(retry(1, "      on: any\n")), [404, 200]);
    await held.after(31_000);

    assert.deepEqual(await ended(held), ["succeeded", null]);
  });

  it("doubles the delay and fails with the last reason when the attempts run out", async () => {
    const held = await harness(post(retry(2, "      delay: 1m\n")), [503, 502, 500]);
    await held.after(61_000);
    assert.equal(held.sent.length, 2);
    await held.after(61_000);
    assert.equal(held.sent.length, 2);
    await held.after(60_000);

    assert.equal(held.sent.length, 3);
    assert.deepEqual(await attempts(held), [
      "notify 1.1 failed",
      "notify 1.2 failed",
      "notify 1.3 failed",
    ]);
    assert.deepEqual(await ended(held), ["failed", "request returned HTTP 500"]);
  });

  it("retries a service which was not reached", async () => {
    const held = await harness(post(retry(1)), ["ECONNREFUSED", 200]);
    const [first] = await held.context.database.repeats.history((await run(held.context)).id);
    assert.equal(first?.failureReason, `${REQUEST_UNREACHABLE_PREFIX}: connect ECONNREFUSED`);
    await held.after(31_000);

    assert.deepEqual(await ended(held), ["succeeded", null]);
  });

  it("retries a step of a run with several, wherever it stands", async () => {
    const request = (id: string, extra = "") => `  - id: ${id}
    request:
      method: POST
      url: https://service.example/${id}
${extra}`;
    for (const steps of [
      [request("first", retry(1)), request("second")],
      [request("first"), request("second", retry(1))],
    ]) {
      const answers = steps[0]?.includes("retry") === true ? [503, 200, 200] : [200, 503, 200];
      const held = await harness(stepsDocument(steps.join("")), answers);
      await held.after(31_000);

      assert.equal(held.sent.length, 3);
      assert.deepEqual(await ended(held), ["succeeded", null]);
    }
  });

  it("fails as before without retry", async () => {
    const held = await harness(post(), [503]);

    assert.deepEqual(await attempts(held), ["notify 1.1 failed"]);
    assert.deepEqual(await ended(held), ["failed", "request returned HTTP 503"]);
  });

  it("drops the waiting attempt when the run is stopped", async () => {
    const held = await harness(post(retry(2)), [503]);
    const current = await run(held.context);
    await held.context.database.cancelTriggerRun({
      organizationId: "org-1",
      triggerRunId: current.id,
      confirmedPeerCount: 0,
    });
    await held.after(120_000);

    assert.equal(held.sent.length, 1);
    assert.deepEqual(await attempts(held), ["notify 1.1 failed", "notify 1.2 skipped"]);
    assert.equal((await run(held.context)).status, "canceled");
  });

  it("keeps waiting across a restart", async () => {
    const held = await harness(post(retry(1)), [503, 200]);
    const second = held.start();
    await drain(second.engine);
    assert.equal(held.sent.length, 1);
    await held.after(31_000, second.engine);

    assert.deepEqual(await ended(held), ["succeeded", null]);
  });

  it("ends at the run deadline while it waits", async () => {
    const held = await harness(post(retry(1, "      delay: 1h\n")), [503]);
    await held.after(24 * 60 * 60_000);

    assert.equal((await run(held.context)).status, "timed_out");
    assert.equal(held.sent.length, 1);
  });

  it("starts counting attempts again on each pass of a repeat", async () => {
    const held = await harness(
      post(`${retry(1)}    repeat:
      from: notify
      while: \${{ true }}
      max: 2
      on_exhausted: continue
`),
      [503, 200, 503, 200],
    );
    await held.after(31_000);
    await held.after(31_000);

    assert.deepEqual(await attempts(held), [
      "notify 1.1 failed",
      "notify 1.2 succeeded",
      "notify 2.1 failed",
      "notify 2.2 succeeded",
    ]);
    assert.deepEqual(await ended(held), ["succeeded", null]);
  });
});

async function agentHarness(extra: string) {
  const context = await fixture(
    stepsDocument(`  - id: fix
    agent: { provider: codex }
    prompt: fix it
    max_runtime: 10m
    idle_timeout: 5m
${extra}`),
  );
  const clock = { at: Date.now() };
  const { handler, engine } = createDurableWorkflowHandler({
    database: context.database,
    entitlements: context.entitlements,
    providers: [context.provider],
    now: () => new Date(clock.at),
    dispatchLaunchMachineIntent: async (intent) => {
      const execution = await context.database.findAgentExecutionByWorkflowStepRunId(
        intent.workflowStepRunId ?? "",
      );
      assert.ok(execution);
      return { execution };
    },
  });
  await handler(context.trigger);
  await drain(engine);
  const fail = async (reason: string) => {
    const [step] = await stepsOf(context);
    const executionId = step?.agentExecutionId;
    assert.ok(executionId);
    await context.database.completeWorkflowAgentExecution({
      executionId,
      executionStatus: "failed",
      stepStatus: "failed",
      result: { status: "failed", reason },
      stepOutput: { status: "failed", reason },
      failureReason: reason,
    });
    await drain(engine);
  };
  return { context, clock, engine, fail };
}

describe("retry of an agent step", () => {
  it("starts a new execution after the daemon went away", async () => {
    const held = await agentHarness(retry(1));
    const [first] = await stepsOf(held.context);
    await held.fail("daemon_disconnected");
    assert.deepEqual(await ended(held), ["running", null]);
    held.clock.at += 31_000;
    await drain(held.engine);

    const [second] = await stepsOf(held.context);
    assert.equal(second?.status, "running");
    assert.notEqual(second?.agentExecutionId, first?.agentExecutionId);
    await held.fail("daemon_disconnected");
    assert.deepEqual(await ended(held), ["failed", "daemon_disconnected"]);
  });

  it("does not retry the agent's own failure", async () => {
    const held = await agentHarness(retry(3));
    await held.fail("agent_execution_failed");

    assert.deepEqual(await attempts(held), ["fix 1.1 failed"]);
    assert.deepEqual(await ended(held), ["failed", "agent_execution_failed"]);
  });
});

const passes = (reason: string) =>
  (["agent", "script", "request"] as const).some((kind) => isTransientFailure(kind, reason));

describe("which failures are retried", () => {
  it("tells a passing reason from a verdict, per kind of step", () => {
    assert.equal(isTransientFailure("agent", "daemon_timeout"), true);
    assert.equal(isTransientFailure("agent", "step_idle_timeout"), false);
    assert.equal(isTransientFailure("agent", "step_hard_timeout"), false);
    assert.equal(isTransientFailure("request", "step_hard_timeout"), true);
    assert.equal(isTransientFailure("request", "request returned HTTP 429"), true);
    assert.equal(isTransientFailure("request", "request returned HTTP 401"), false);
    assert.equal(isTransientFailure("request", "request failed: bad header"), false);
    assert.equal(isTransientFailure("script", "script exited 1"), false);
  });

  it("has an answer for every failure reason Hub names", () => {
    const passing = NAMED_FAILURE_REASONS.filter(passes);
    assert.deepEqual(passing.toSorted(), [
      "The daemon is not connected to this Hub, so it cannot run the script.",
      "daemon_disconnected",
      "daemon_restarted",
      "daemon_timeout",
      "daemon_unreachable",
      REQUEST_INTERRUPTED_REASON,
      "step_hard_timeout",
    ]);
    // A new reason fails here until someone decides whether it can pass.
    assert.deepEqual(
      NAMED_FAILURE_REASONS.filter((reason) => !passing.includes(reason)).toSorted(),
      [
        // Also what a host without a usable \`stty\` says every time.
        "The GitHub token did not reach the script.",
        "This Hub cannot run scripts: it has no daemon terminal channel.",
        "agent_execution_failed",
        "agent_interrupted",
        "approval_rejected",
        "concurrency_group_invalid",
        "daemon_not_registered",
        "execution_authority_stopped",
        "execution_credentials_unavailable",
        "launch_failed",
        "mcp_connection_host_refused",
        // A notify step takes no retry: the message may have arrived.
        NOTIFY_INTERRUPTED_REASON,
        "repeat_exhausted",
        "run_cost_limit",
        "script interrupted: Hub restarted while it was running",
        "step_idle_timeout",
        "stored_key_unavailable",
        "tenant_authority_mismatch",
        "workflow_condition_evaluation_failed",
        "workflow_configuration_revision_required",
        "workflow_environment_unavailable",
        "workflow_timed_out",
        "workflow_value_evaluation_failed",
        // A retry runs in the same run, which does not get a second worktree.
        "worktree_missing: the daemon no longer has the worktree of this run",
      ],
    );
  });

  it("never retries a person's answer or a limit, even with on: any", () => {
    for (const reason of ["approval_rejected", "run_cost_limit", "whole_run_timeout"])
      assert.equal(isRetryable("agent", "any", reason), false, reason);
  });
});

describe("retry in a trigger document", () => {
  it("counts every attempt and delay in the run deadline", () => {
    const compiled = compileTriggerDocument(
      post(`    max_runtime: 1m
${retry(2, "      delay: 10s\n")}`),
    );
    assert.equal(compiled.events[0]?.maxRuntimeMs, 3 * 60_000 + 10_000 + 20_000);
  });

  it("refuses attempts and delays outside their bounds, and retry on a wait", () => {
    const refuses = (document: string, message: RegExp) =>
      assert.throws(() => compileTriggerDocument(document), message);
    refuses(post(retry(6)), /retry/u);
    refuses(post(retry(1, "      delay: 2s\n")), /between 5s and 1h/u);
    refuses(
      stepsDocument(`  - id: pause
    wait:
      delay: 1m
${retry(1)}`),
      /retry/u,
    );
  });
});
