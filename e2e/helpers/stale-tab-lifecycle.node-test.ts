import { deepStrictEqual, equal, rejects } from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { StaleTabLifecycle } from "./stale-tab-lifecycle.js";

function report(lifecycle: StaleTabLifecycle): unknown {
  const line = lifecycle.failureLine("failed", "passed");
  if (line === undefined) throw new Error("missing failure line");
  return JSON.parse(line.slice("stale-tab lifecycle ".length));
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
    childExit: { at: 4, code: null, signal: "SIGTERM" },
  });
});
