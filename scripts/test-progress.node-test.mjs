import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";

import { ProgressReporter } from "./vitest-progress-reporter.mjs";
import { PROGRESS_FILE, progressPath, resetProgress, unfinishedFiles } from "./test-progress.mjs";
import { shardEnvironment } from "./test-parallel.mjs";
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
  assert.match(printed, /Shard 1\/6: not finished: b\.test\.ts$/mu);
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

test("a file that was queued or collected but never ended is unfinished", () => {
  const text = [
    line("queued", "stuck-import.test.ts"),
    line("queued", "hangs-after-collect.test.ts"),
    line("collected", "hangs-after-collect.test.ts"),
    line("queued", "ok.test.ts"),
    line("collected", "ok.test.ts"),
    line("start", "ok.test.ts"),
    line("end", "ok.test.ts"),
  ].join("");
  assert.deepEqual(unfinishedFiles(text), ["stuck-import.test.ts", "hangs-after-collect.test.ts"]);
});

test("the shard environment sends progress to the report directory as an absolute path", () => {
  const withReports = shardEnvironment("/run/shard-1", { TEST_SHARD_REPORT_DIR: "/out" });
  assert.equal(withReports.HUB_TEST_PROGRESS_FILE, `/out/${PROGRESS_FILE}`);
  const without = shardEnvironment("/run/shard-1", {});
  assert.equal(without.HUB_TEST_PROGRESS_FILE, `/run/shard-1/${PROGRESS_FILE}`);
});

test("the Vitest config emits progress, JSON, and human-readable results for a shard", (t) => {
  const directory = workDirectory(t);
  const progress = join(directory, PROGRESS_FILE);
  const report = join(directory, "results.json");
  const repository = join(import.meta.dirname, "..");
  const file = "src/db/runtime/internal/pool-options.test.ts";
  const result = spawnSync(
    process.execPath,
    [join(repository, "node_modules/vitest/vitest.mjs"), "run", `--outputFile=${report}`, file],
    {
      cwd: repository,
      env: { ...process.env, HUB_TEST_PROGRESS_FILE: progress },
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(stripVTControlCharacters(result.stdout), /Test Files\s+1 passed/u);
  const json = JSON.parse(readFileSync(report, "utf8"));
  assert.equal(json.success, true);
  assert.deepEqual(
    json.testResults.map((entry) => entry.name),
    [join(repository, file)],
  );
  const events = readFileSync(progress, "utf8")
    .trim()
    .split("\n")
    .map((entry) => entry.split(" ").slice(1).join(" "));
  assert.deepEqual(
    events,
    ["queued", "collected", "start", "end"].map((event) => `${event} ${file}`),
  );
});
