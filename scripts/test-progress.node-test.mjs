import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import ProgressReporter from "./vitest-progress-reporter.mjs";
import { PROGRESS_FILE, progressPath, resetProgress, unfinishedFiles } from "./test-progress.mjs";
import { runShardJob } from "./test-shard.mjs";

function workDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "hub-progress-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const stamp = "2026-12-01T00:00:00.000Z";
const line = (event, file) => `${stamp} ${event} ${file}\n`;

test("a file whose last event is a start is unfinished, and a retried file counts by its last event", () => {
  const text = [
    line("start", "a.test.ts"),
    line("start", "b.test.ts"),
    line("end", "a.test.ts"),
    line("start", "c.test.ts"),
    line("end", "c.test.ts"),
    line("start", "a.test.ts"),
    "torn",
  ].join("");
  assert.deepEqual(unfinishedFiles(text), ["a.test.ts", "b.test.ts"]);
  assert.deepEqual(unfinishedFiles(""), []);
});

test("progress goes to the report directory when there is one", () => {
  assert.equal(progressPath({ TEST_SHARD_REPORT_DIR: "/out" }, "/run"), `/out/${PROGRESS_FILE}`);
  assert.equal(progressPath({}, "/run"), `/run/${PROGRESS_FILE}`);
});

test("the reporter notes each file as it starts and ends, relative to the working directory", (t) => {
  const directory = workDirectory(t);
  const path = join(directory, "nested", PROGRESS_FILE);
  const before = process.env.HUB_TEST_PROGRESS_FILE;
  process.env.HUB_TEST_PROGRESS_FILE = path;
  t.after(() => {
    if (before === undefined) delete process.env.HUB_TEST_PROGRESS_FILE;
    else process.env.HUB_TEST_PROGRESS_FILE = before;
  });
  const reporter = new ProgressReporter();
  const module = { moduleId: join(process.cwd(), "src", "a.test.ts") };
  reporter.onTestModuleStart(module);
  assert.deepEqual(unfinishedFiles(readFileSync(path, "utf8")), ["src/a.test.ts"]);
  reporter.onTestModuleEnd(module);
  assert.deepEqual(unfinishedFiles(readFileSync(path, "utf8")), []);
  delete process.env.HUB_TEST_PROGRESS_FILE;
  reporter.onTestModuleStart(module);
});

function stoppedRun(exitCode) {
  return {
    exitCode,
    durationMs: 1000,
    counts: { passed: 0, failed: 0, skipped: 0 },
    failedFiles: exitCode === 0 ? [] : ["a.test.ts", "b.test.ts"],
    log: undefined,
  };
}

async function shardJob(directory, exitCode) {
  const printed = [];
  await runShardJob({
    title: "Shard 1/6",
    label: "shard-1",
    files: ["a.test.ts", "b.test.ts"],
    root: "/repo",
    execute: async () => stoppedRun(exitCode),
    env: {},
    host: "h",
    reportDir: directory,
    print: (text) => printed.push(text),
  });
  const summary = JSON.parse(readFileSync(join(directory, "shard-1.summary.json"), "utf8"));
  return { printed: printed.join("\n"), summary };
}

test("a stopped shard names the files that started and did not finish", async (t) => {
  const directory = workDirectory(t);
  writeFileSync(
    join(directory, PROGRESS_FILE),
    line("start", "a.test.ts") + line("end", "a.test.ts") + line("start", "b.test.ts"),
  );
  const { printed, summary } = await shardJob(directory, 1);
  assert.match(printed, /Shard 1\/6: started and not finished: b\.test\.ts$/mu);
  assert.deepEqual(summary.unfinishedFiles, ["b.test.ts"]);
});

test("a passing shard reports no unfinished files, and a new run clears an old progress file", async (t) => {
  const directory = workDirectory(t);
  writeFileSync(join(directory, PROGRESS_FILE), line("start", "b.test.ts"));
  const { printed, summary } = await shardJob(directory, 0);
  assert.doesNotMatch(printed, /not finished/u);
  assert.deepEqual(summary.unfinishedFiles, []);
  resetProgress(directory);
  assert.throws(() => readFileSync(join(directory, PROGRESS_FILE)), { code: "ENOENT" });
  resetProgress(undefined);
});
