import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { readDaemonWaitMark } from "../daemons/capacity-mark.js";
import { testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { readRunDaemonWait } from "../triggers/run-daemon-wait.js";
import { daemonEngine, FIRST, SECOND } from "./test-utils/daemon-engine.js";

const ONE_STEP = `
target: { daemon: [one, two], cwd: /workspace }
steps:
  - id: work
    agent: { provider: codex, mode: full-access }
    prompt: Handle it
    max_runtime: 1h
`;

const PINNED = ONE_STEP.replace("[one, two]", "one");

const CONTINUED = `
run:
  target: { daemon: [one, two], cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  continuation: { mode: key, key: release }
  prompt: Handle it
  max_runtime: 1h
`;

type Context = Awaited<ReturnType<typeof daemonEngine>>;

async function cap(context: Context, daemonId: string, maxAgents: number | null) {
  assert.equal(await context.database.capacity.setMaxAgents("org-1", daemonId, maxAgents), true);
}

/** Runs are waited on oldest first, so each needs its own moment. */
async function startRuns(context: Context, count: number) {
  for (let started = 0; started < count; started += 1) {
    context.advance(10);
    await context.start();
  }
}

async function finish(context: Context, index: number) {
  const stepRunId = context.intents[index]?.workflowStepRunId;
  assert.ok(stepRunId);
  const execution = await context.database.findAgentExecutionByWorkflowStepRunId(stepRunId);
  assert.ok(execution);
  await context.database.completeWorkflowAgentExecution({
    executionId: execution.id,
    executionStatus: "succeeded",
    stepStatus: "succeeded",
    result: {},
    stepOutput: {},
  });
}

async function retry(context: Context, engine = context.engine) {
  context.advance(31_000);
  await engine.processAvailable();
}

async function loads(context: Context) {
  const rows = await context.database.capacity.listLoads("org-1");
  return new Map(rows.map(({ daemonId, agents }) => [daemonId, agents]));
}

async function waitingSteps(context: Context) {
  const { rows } = await testDatabaseRuntime(context.database).query<{
    trigger_run_id: string;
    output: unknown;
  }>("select trigger_run_id, output from workflow_step_runs where status = 'pending'");
  return rows.filter(({ output }) => readDaemonWaitMark(output) !== undefined);
}

/** The conversation of `key: release` lives on the first daemon. */
async function rememberConversation(context: Context) {
  await context.database.saveAgentSession({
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
  });
}

const placedOn = (context: Context) =>
  context.intents.map(({ environment }) => environment.daemonId);

describe("a daemon with a limit on agents", () => {
  it("starts everything when there is no limit", async () => {
    const context = await daemonEngine(PINNED, new Set([FIRST]), { listed: false });
    await startRuns(context, 3);
    await context.engine.processAvailable();

    assert.equal(context.intents.length, 3);
    assert.equal((await loads(context)).get(FIRST), 3);
    await context.engine.stop();
  });

  it("holds the second run and starts it when the first ends", async () => {
    const context = await daemonEngine(PINNED, new Set([FIRST]), { listed: false });
    await cap(context, FIRST, 1);
    await startRuns(context, 2);
    await context.engine.processAvailable();
    assert.equal(context.intents.length, 1);

    const [waiting] = await waitingSteps(context);
    assert.ok(waiting);
    const steps = await context.database.listWorkflowStepRunsForTriggerRun(waiting.trigger_run_id);
    assert.deepEqual(await readRunDaemonWait(context.database, [], steps), {
      daemonSlug: "one",
      agents: 1,
      limit: 1,
    });

    await retry(context);
    assert.equal(context.intents.length, 1);
    await finish(context, 0);
    await retry(context);

    assert.equal(context.intents.length, 2);
    assert.deepEqual(await waitingSteps(context), []);
    await context.engine.stop();
  });

  it("sends a step to the second listed daemon when the first is full", async () => {
    const context = await daemonEngine(ONE_STEP, new Set([FIRST, SECOND]));
    await cap(context, FIRST, 1);
    await startRuns(context, 2);
    await context.engine.processAvailable();

    assert.deepEqual(placedOn(context), [FIRST, SECOND]);
    await context.engine.stop();
  });

  it("starts on whichever listed daemon frees first", async () => {
    const context = await daemonEngine(ONE_STEP, new Set([FIRST, SECOND]));
    await cap(context, FIRST, 1);
    await cap(context, SECOND, 1);
    await startRuns(context, 3);
    await context.engine.processAvailable();
    assert.equal(context.intents.length, 2);

    await finish(context, 1);
    await retry(context);

    assert.deepEqual(placedOn(context), [FIRST, SECOND, SECOND]);
    await context.engine.stop();
  });

  it("lets a follow-up join its conversation's running agent", async () => {
    const context = await daemonEngine(CONTINUED, new Set([FIRST, SECOND]));
    await cap(context, FIRST, 1);
    await startRuns(context, 1);
    await context.engine.processAvailable();
    await rememberConversation(context);
    await startRuns(context, 1);
    await context.engine.processAvailable();

    assert.deepEqual(placedOn(context), [FIRST, FIRST]);
    assert.equal((await loads(context)).get(FIRST), 1);
    await context.engine.stop();
  });

  it("makes a continuation wait for its own daemon although another is free", async () => {
    const context = await daemonEngine(CONTINUED, new Set([FIRST, SECOND]));
    await cap(context, FIRST, 1);
    await startRuns(context, 1);
    await context.engine.processAvailable();
    // The agent holding the only place turns out to belong to another conversation.
    await testDatabaseRuntime(context.database).query(
      `update agent_executions
       set launch_intent = jsonb_set(launch_intent, '{continuation,key}', '"other"')`,
    );
    await rememberConversation(context);
    await startRuns(context, 1);
    await context.engine.processAvailable();

    assert.deepEqual(placedOn(context), [FIRST]);
    const [waiting] = await waitingSteps(context);
    assert.deepEqual(readDaemonWaitMark(waiting?.output)?.daemons, [FIRST]);
    await context.engine.stop();
  });

  it("times out a run which never got room, and says why", async () => {
    const context = await daemonEngine(PINNED, new Set([FIRST]), { listed: false });
    await cap(context, FIRST, 1);
    await startRuns(context, 2);
    await context.engine.processAvailable();
    const [waiting] = await waitingSteps(context);
    assert.ok(waiting);

    context.advance(2 * 60 * 60_000);
    await context.engine.processAvailable();

    const run = await context.database.findTriggerRunById(waiting.trigger_run_id);
    assert.equal(run?.status, "timed_out");
    assert.equal(
      run?.outcome === "accepted" && run.failureReason,
      "No room on one before the deadline",
    );
    await context.engine.stop();
  });

  it("never passes the limit with many runs at once", async () => {
    const context = await daemonEngine(PINNED, new Set([FIRST]), { listed: false });
    await cap(context, FIRST, 3);
    await startRuns(context, 20);
    const engines = [context.engine, context.another(), context.another(), context.another()];
    await Promise.all(engines.map((engine) => engine.processAvailable()));
    await retry(context);

    assert.equal(context.intents.length, 3);
    assert.equal((await loads(context)).get(FIRST), 3);
    await Promise.all(engines.map((engine) => engine.stop()));
  });

  it("keeps the queue across a restart", async () => {
    const context = await daemonEngine(PINNED, new Set([FIRST]), { listed: false });
    await cap(context, FIRST, 1);
    await startRuns(context, 2);
    await context.engine.processAvailable();
    const restarted = await context.restart();
    await retry(context, restarted);
    assert.equal(context.intents.length, 1);

    await finish(context, 0);
    await retry(context, restarted);

    assert.equal(context.intents.length, 2);
    await restarted.stop();
  });
});
