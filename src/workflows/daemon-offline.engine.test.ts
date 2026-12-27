import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { readRunDaemonWait } from "../triggers/run-daemon-wait.js";
import { daemonEngine, FIRST, SECOND } from "./test-utils/daemon-engine.js";

const AGENT = `
target: { daemon: [one, two], cwd: /workspace }
steps:
  - id: work
    agent: { provider: codex, mode: full-access }
    prompt: Handle it
    max_runtime: 1h
`;

const SCRIPT = `
target: { daemon: [one, two], cwd: /workspace }
steps:
  - id: build
    script: make build
`;

type Context = Awaited<ReturnType<typeof daemonEngine>>;

/** Both halves of being away: Hub cannot send to it, and its record says so. */
async function offline(context: Context, connected: Set<string>, daemonId: string) {
  connected.delete(daemonId);
  await context.database.setDaemonPresence(daemonId, "offline");
}

async function online(context: Context, connected: Set<string>, daemonId: string) {
  connected.add(daemonId);
  await context.database.setDaemonPresence(daemonId, "connected");
}

async function started(body: string, away: readonly string[]) {
  const connected = new Set([FIRST, SECOND]);
  const context = await daemonEngine(body, connected);
  for (const daemonId of away) await offline(context, connected, daemonId);
  await context.start();
  await context.engine.processAvailable();
  return { context, connected };
}

async function theRun(context: Context) {
  const { rows } = await testDatabaseRuntime(context.database).query<{ id: string }>(
    "select id from trigger_runs",
  );
  const run = await context.database.findTriggerRunById(rows[0]?.id ?? "");
  assert.ok(run?.outcome === "accepted");
  return run;
}

async function notice(context: Context) {
  const run = await theRun(context);
  const steps = await context.database.listWorkflowStepRunsForTriggerRun(run.id);
  return readRunDaemonWait(context.database, [], steps);
}

async function reachDeadline(context: Context) {
  context.advance(3 * 60 * 60_000);
  await context.engine.processAvailable();
  return theRun(context);
}

describe.each([
  ["an agent step", AGENT],
  ["a script step", SCRIPT],
])("%s with its daemons away", (_, body) => {
  it("says which daemon it waits for, then that it was offline until the deadline", async () => {
    const { context } = await started(body, [FIRST, SECOND]);
    assert.equal((await notice(context))?.daemonSlug, "one");

    const run = await reachDeadline(context);
    assert.equal(run.status, "timed_out");
    assert.equal(run.failureReason, "daemon one was offline until the deadline");
    await context.engine.stop();
  });

  it("says nothing while one of the two is there", async () => {
    const { context } = await started(body, [FIRST]);
    assert.equal(await notice(context), undefined);
    await context.engine.stop();
  });

  it("keeps the ordinary timeout when a daemon is back at the deadline", async () => {
    const { context, connected } = await started(body, [FIRST, SECOND]);
    // Back, though Hub has not tried again yet.
    await context.database.setDaemonPresence(SECOND, "connected");
    assert.equal(connected.has(SECOND), false);
    assert.equal(await notice(context), undefined);

    const run = await reachDeadline(context);
    assert.equal(run.failureReason, "whole_run_timeout");
    await context.engine.stop();
  });
});

describe("a step which started and then lost its daemon", () => {
  it("keeps the ordinary timeout, though it had waited first", async () => {
    const { context, connected } = await started(AGENT, [FIRST, SECOND]);
    await online(context, connected, FIRST);
    context.advance(31_000);
    await context.engine.processAvailable();
    assert.equal(context.intents.length, 1);
    await offline(context, connected, FIRST);

    const run = await reachDeadline(context);
    assert.doesNotMatch(run.failureReason ?? "", /offline/);
    await context.engine.stop();
  });
});
