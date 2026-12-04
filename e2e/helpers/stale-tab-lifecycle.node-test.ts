import { deepStrictEqual, equal, rejects } from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { StaleTabLifecycle } from "./stale-tab-lifecycle.js";

function report(lifecycle: StaleTabLifecycle): Record<string, unknown> {
  const line = lifecycle.failureLine("failed", "passed");
  if (line === undefined) throw new Error("missing failure line");
  const parsed: unknown = JSON.parse(line.slice("stale-tab lifecycle ".length));
  if (typeof parsed !== "object" || parsed === null) throw new Error("line is not an object");
  return Object.fromEntries(Object.entries(parsed));
}

await test("passes the fetch result through and emits no line on success or skip", async () => {
  const lifecycle = new StaleTabLifecycle();
  const response = {};
  lifecycle.appReady();
  equal(await lifecycle.observeRouteFetch(async () => response), response);
  lifecycle.teardownStarted();
  equal(lifecycle.failureLine("passed", "passed"), undefined);
  equal(lifecycle.failureLine("skipped", "passed"), undefined);
  equal(lifecycle.failureLine(undefined, "passed"), undefined);
  equal(lifecycle.failureLine("failed", "failed"), undefined);
});

await test("records a ready child exit and failed fetch before teardown without retaining errors", async () => {
  const lifecycle = new StaleTabLifecycle();
  const child = spawn(process.execPath, ["-e", "process.exit(21)"], { stdio: "ignore" });
  lifecycle.watchChild(child);
  lifecycle.appReady();
  await once(child, "exit");
  const refusal = new Error("synthetic private error text");
  const first = lifecycle.observeRouteFetch(async () => {
    throw refusal;
  });
  await rejects(first, (error) => error === refusal);
  await rejects(
    lifecycle.observeRouteFetch(async () => {
      throw new Error("another private field");
    }),
  );
  lifecycle.teardownStarted();
  deepStrictEqual(report(lifecycle), {
    ready: 1,
    lastRouteFetchStart: 5,
    firstRouteFetchFailure: { start: 3, at: 4 },
    teardown: 6,
    childWatched: true,
    childExit: { at: 2, code: 21, signal: null },
  });
});

await test("keeps the failed fetch start paired across overlapping fetch and teardown", async () => {
  const lifecycle = new StaleTabLifecycle();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  lifecycle.watchChild(child);
  const pending = lifecycle.observeRouteFetch(async () => {
    await once(child, "exit");
    throw new Error("synthetic failure after teardown");
  });
  const rejected = rejects(pending);
  await lifecycle.observeRouteFetch(async () => "other response");
  lifecycle.teardownStarted();
  child.kill("SIGTERM");
  await rejected;
  deepStrictEqual(report(lifecycle), {
    ready: null,
    lastRouteFetchStart: 2,
    firstRouteFetchFailure: { start: 1, at: 5 },
    teardown: 3,
    childWatched: true,
    childExit: { at: 4, code: null, signal: "SIGTERM" },
  });
});

await test("waits a bounded time for the exit event after a forced stop", async () => {
  const lifecycle = new StaleTabLifecycle();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  lifecycle.watchChild(child);
  lifecycle.teardownStarted();
  child.kill("SIGKILL");
  await lifecycle.settleChildExit();
  deepStrictEqual(report(lifecycle), {
    ready: null,
    lastRouteFetchStart: null,
    firstRouteFetchFailure: null,
    teardown: 1,
    childWatched: true,
    childExit: { at: 2, code: null, signal: "SIGKILL" },
  });
});

await test("reports an unwatched child and does not hang on a child that never exits", async () => {
  const unwatched = new StaleTabLifecycle();
  await unwatched.settleChildExit();
  equal(report(unwatched)["childWatched"], false);

  const lifecycle = new StaleTabLifecycle();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  lifecycle.watchChild(child);
  await lifecycle.settleChildExit(20);
  const line = report(lifecycle);
  child.kill("SIGKILL");
  await once(child, "exit");
  equal(line["childWatched"], true);
  equal(line["childExit"], null);
});
