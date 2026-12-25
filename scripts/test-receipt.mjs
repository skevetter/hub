import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  createReadStream,
  lstatSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { copyFile, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  isEntrypoint,
  printRunContext,
  readRepository,
  repositoryFor,
  requireGit,
} from "./test-context.mjs";
import { takeTestLock, waitForTestGroup, watchTestSignals } from "./test-worker-group.mjs";

const reportVariable = "HUB_TEST_RUN_REPORT";

function cleanHead(directory) {
  const repo = readRepository(directory);
  if (repo.dirty) throw new Error("Test receipts require a clean Git worktree.");
  return { ...repo, ...revision(directory, repo.head) };
}

function revision(directory, ref) {
  const head = requireGit(directory, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  const tree = requireGit(directory, ["rev-parse", "--verify", `${head}^{tree}`]).trim();
  return { head, tree };
}

async function execute(args, { cwd, report, log, stdio, signal, lock }) {
  signal?.throwIfAborted();
  const [command, ...rest] = args;
  const child = spawn(command, rest, {
    cwd,
    env: { ...process.env, [reportVariable]: report },
    stdio: [stdio, "pipe", "pipe"],
    detached: true,
  });
  let logError;
  for (const [stream, output] of [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr],
  ]) {
    stream.on("data", (chunk) => {
      try {
        if (!logError) writeFileSync(log.fd, chunk);
      } catch (error) {
        logError = error;
      }
      if (stdio === "inherit" && !output.write(chunk)) {
        stream.pause();
        output.once("drain", () => stream.resume());
      }
    });
  }
  // A wrapped runner can be waiting for its own detached groups to stop.
  const { exitCode, error } = await waitForTestGroup(child, { signal, lock, graceMs: 20_000 });
  if (error || logError) throw error ?? logError;
  return signal?.aborted ? 1 : exitCode;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function receiptHash(payload) {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

async function fileHash(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function logPath(directory, hash) {
  return join(directory, "logs", `${hash}.log`);
}

function checkReceiptHeader(receipt, { head, tree }) {
  if (receipt.version !== 4 || receipt.cleanTree !== true || !Array.isArray(receipt.commands)) {
    throw new Error("Unsupported or invalid test receipt. Record fresh evidence.");
  }
  const { sha256, ...payload } = receipt;
  if (receipt.head !== head || receipt.tree !== tree) {
    throw new Error("The test receipt does not match the requested commit and tree.");
  }
  if (receiptHash(payload) !== sha256) throw new Error("Test receipt integrity hash differs.");
}

function checkTestedRoot(entry, root) {
  const testedRoot =
    entry.testedRoot === null && entry.counts === null ? entry.root : entry.testedRoot;
  if (testedRoot !== root)
    throw new Error(`A receipt entry ran in a different worktree than ${root}.`);
}

async function checkReceipt(receipt, { head, tree }, directory, root) {
  checkReceiptHeader(receipt, { head, tree });
  for (const entry of receipt.commands) {
    if (entry.head !== head || entry.tree !== tree)
      throw new Error("A receipt entry has a different commit or tree.");
    if (entry.root !== root)
      throw new Error(`A receipt entry ran in a different worktree than ${root}.`);
    if (entry.inProgress === true) continue;
    checkTestedRoot(entry, root);
    if (
      !/^[a-f0-9]{64}$/u.test(entry.logSha256 ?? "") ||
      (await fileHash(logPath(directory, entry.logSha256)).catch(() => null)) !== entry.logSha256
    ) {
      throw new Error("A test receipt log is missing or its log hash differs.");
    }
  }
}

async function readJson(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    if (!(await file.stat()).isFile()) throw new Error(`Expected a regular file at ${path}.`);
    return JSON.parse(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

function checkExpectedHead(head, expectedHead) {
  if (expectedHead !== undefined && head !== expectedHead)
    throw new Error(
      `HEAD changed while the test runner was active (started at ${expectedHead}, now ${head}).`,
    );
}

function summarizeResults(results) {
  const selectedFiles = [...new Set(results.flatMap(({ files }) => files))].sort();
  const counts = { passed: 0, failed: 0, skipped: 0 };
  for (const result of results) {
    for (const key of Object.keys(counts)) counts[key] += result.counts[key];
  }
  return { selectedFiles, counts };
}

export function publishTestMetrics(
  results,
  checks = [],
  directory = process.cwd(),
  { signal, expectedHead } = {},
) {
  signal?.throwIfAborted();
  const report = process.env[reportVariable];
  if (!report && expectedHead === undefined) return;
  const root = realpathSync(directory);
  const head = requireGit(root, ["rev-parse", "--verify", "HEAD"]).trim();
  checkExpectedHead(head, expectedHead);
  if (!report) return;
  const { selectedFiles, counts } = summarizeResults(results);
  const data = JSON.stringify({ root, head, selectedFiles, counts, checks });
  signal?.throwIfAborted();
  writeFileSync(report, data, { flag: "wx" });
}

function passingCounts(counts) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  return counts && count(counts.passed) && count(counts.skipped) && counts.failed === 0;
}

export async function readTestMetrics(path, testedRoot, testedHead) {
  const metrics = await readJson(path);
  if (metrics === undefined) return undefined;
  const { root, head, selectedFiles, counts, checks } = metrics ?? {};
  const strings = (items) =>
    Array.isArray(items) && items.every((value) => typeof value === "string");
  if (
    typeof root !== "string" ||
    typeof head !== "string" ||
    !strings(selectedFiles) ||
    !strings(checks) ||
    !passingCounts(counts)
  ) {
    throw new Error("The command produced invalid or failing test metrics.");
  }
  if (root !== testedRoot || head !== testedHead) {
    throw new Error(`The command tested ${root} at ${head}, not ${testedRoot} at ${testedHead}.`);
  }
  return metrics;
}

async function replaceReceipt({ destination, pending }, { head, tree }, commands, signal) {
  const payload = { version: 4, head, tree, cleanTree: true, commands };
  const data = { ...payload, sha256: receiptHash(payload) };
  let published = false;
  try {
    await writeFile(pending, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    if (signal?.aborted) return false;
    renameSync(pending, destination);
    published = true;
    return true;
  } finally {
    if (!published) await rm(pending, { force: true });
  }
}

async function prepareReceipt({ receiptDir, destination, pending }, { root, head, tree }, command) {
  const existing = await readJson(destination);
  const commit = { head, tree };
  if (existing) await checkReceipt(existing, commit, receiptDir, root);
  const previous = existing?.commands ?? [];
  const commands = previous.filter(
    (item) => JSON.stringify(item.command) !== JSON.stringify(command),
  );
  const repeat = commands.length !== previous.length;
  const startedAt = new Date().toISOString();
  if (repeat) {
    const inProgress = { root, head, tree, command, startedAt, inProgress: true };
    await replaceReceipt({ destination, pending }, commit, [...commands, inProgress]);
  }
  return { commands, repeat, startedAt };
}

async function collectTestEntry({
  directory,
  command,
  repo,
  startedAt,
  temp,
  run,
  checkUnchanged,
}) {
  const { root, branch, head, tree } = repo;
  const report = join(temp, "metrics.json");
  const started = performance.now();
  const logFile = join(temp, "command.log");
  const log = await open(logFile, "wx", 0o600);
  let code;
  try {
    code = await execute(command, { cwd: directory, report, log, ...run });
  } finally {
    await log.close();
  }
  const completedAt = new Date().toISOString();
  const durationMs = Math.round(performance.now() - started);
  let metrics;
  let metricsError;
  if (code === 0) {
    checkUnchanged();
    try {
      metrics = await readTestMetrics(report, root, head);
    } catch (error) {
      code = 1;
      metricsError = error;
    }
  }
  metrics ??= { root, selectedFiles: [], counts: null, checks: [] };
  const { root: testedRoot, selectedFiles, counts, checks } = metrics;
  const entry = {
    root,
    testedRoot,
    branch,
    head,
    tree,
    command,
    exitCode: code,
    selectedFiles: [...selectedFiles].sort(),
    counts,
    checks,
    durationMs,
    startedAt,
    completedAt,
    nodeVersion: process.version,
    vitestVersion:
      (await readJson(join(directory, "node_modules/vitest/package.json")))?.version ?? null,
    logSha256: await fileHash(logFile),
  };
  if (code === 0) checkUnchanged();
  return { entry, logFile, metricsError };
}

async function copyReceiptLog(logFile, receiptDir, hash) {
  await mkdir(join(receiptDir, "logs"), { recursive: true, mode: 0o700 });
  await copyFile(logFile, logPath(receiptDir, hash), constants.COPYFILE_EXCL).catch(
    async (error) => {
      if (error.code !== "EEXIST" || (await fileHash(logPath(receiptDir, hash))) !== hash)
        throw error;
    },
  );
}

function testRunResult(code, metricsError, path) {
  if (metricsError) throw metricsError;
  return { code, path };
}

function requireTestCommand(command) {
  if (!command.length) throw new Error("A test command is required.");
}

export async function recordTestRun(directory, command, { stdio = "inherit", signal } = {}) {
  requireTestCommand(command);
  const repo = cleanHead(directory);
  const { branch, head } = repo;
  const checkUnchanged = () => {
    const current = cleanHead(directory);
    if (current.head !== head || current.branch !== branch)
      throw new Error("HEAD or branch changed while the command ran.");
  };
  const receiptDir = join(directory, ".test-receipts");
  await mkdir(receiptDir, { recursive: true });
  const destination = join(receiptDir, `${head}.json`);
  const pending = join(receiptDir, `${head}.tmp-${process.pid}`);
  const paths = { receiptDir, destination, pending };
  const lock = await takeTestLock(join(receiptDir, `${head}.lock`), "receipt");
  let temp;
  try {
    const { commands, repeat, startedAt } = await prepareReceipt(paths, repo, command);
    signal?.throwIfAborted();
    checkUnchanged();
    temp = await mkdtemp(join(tmpdir(), "hub-receipt-"));
    const { entry, logFile, metricsError } = await collectTestEntry({
      directory,
      command,
      repo,
      startedAt,
      temp,
      run: { stdio, signal, lock },
      checkUnchanged,
    });
    const code = entry.exitCode;
    if (code !== 0 && !repeat) return testRunResult(code, metricsError, null);
    await copyReceiptLog(logFile, receiptDir, entry.logSha256);
    if (signal?.aborted) return { code: 1, path: null };
    await rm(temp, { recursive: true });
    temp = undefined;
    const published = await replaceReceipt(paths, repo, [...commands, entry], signal);
    if (!published) return { code: 1, path: null };
    return testRunResult(code, metricsError, destination);
  } finally {
    try {
      if (temp) await rm(temp, { recursive: true });
    } finally {
      lock.release();
    }
  }
}

function checkCompletedCommands(commands) {
  const incomplete = commands.find(
    (entry) => entry.inProgress === true || (entry.exitCode ?? 0) !== 0,
  );
  if (!incomplete) return;
  const command = incomplete.command.map((part) => JSON.stringify(part)).join(" ");
  if (incomplete.inProgress === true)
    throw new Error(`The latest run of ${command} did not record a completed result.`);
  throw new Error(`The latest run of ${command} failed with exit code ${incomplete.exitCode}.`);
}

export async function verifyReceipt(directory, sha) {
  if (!/^[a-f0-9]{7,64}$/iu.test(sha ?? "")) throw new Error("--verify requires a Git commit SHA.");
  const commit = revision(directory, sha);
  const receiptDir = join(directory, ".test-receipts");
  const path = join(receiptDir, `${commit.head}.json`);
  const initial = lstatSync(path, { throwIfNoEntry: false });
  const receipt = await readJson(path);
  if (!receipt) throw new Error(`No test receipt exists for ${commit.head}.`);
  await checkReceipt(receipt, commit, receiptDir, realpathSync(directory));
  checkCompletedCommands(receipt.commands);
  if (lstatSync(join(receiptDir, `${commit.head}.lock`), { throwIfNoEntry: false }))
    throw new Error(
      "A test receipt writer lock exists. Retry verification after recording completes.",
    );
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (!initial || !current || current.dev !== initial.dev || current.ino !== initial.ino)
    throw new Error("The test receipt changed during verification. Retry verification.");
  return receipt;
}

function printVerifiedReceipt(receipt) {
  console.log(`Green test evidence for ${receipt.head} from a clean tree`);
  for (const entry of receipt.commands) {
    const time = (entry.durationMs / 1000).toFixed(2);
    console.log(`  ${entry.command.map((part) => JSON.stringify(part)).join(" ")} in ${time}s`);
    if (entry.counts) {
      const { passed, failed, skipped } = entry.counts;
      console.log(`    ${passed} passed, ${failed} failed, ${skipped} skipped`);
    } else {
      console.log("    Tested root was not confirmed by metrics.");
    }
    for (const file of entry.selectedFiles) console.log(`    ${file}`);
    for (const check of entry.checks) console.log(`    ${check}`);
  }
}

async function main(args, signal) {
  const delimiter = args.indexOf("--");
  const { values } = parseArgs({
    args: delimiter === -1 ? args : args.slice(0, delimiter),
    options: { root: { type: "string" }, verify: { type: "string" } },
  });
  const root = repositoryFor(import.meta.url, values.root);
  if (values.verify !== undefined) {
    if (delimiter !== -1) throw new Error("Use --verify <sha> or -- <command> [arguments].");
    printRunContext(root, `verify the test receipt for ${values.verify}`);
    const receipt = await verifyReceipt(root, values.verify);
    signal.throwIfAborted();
    printVerifiedReceipt(receipt);
    return 0;
  }
  const command =
    delimiter === -1
      ? [
          process.execPath,
          fileURLToPath(new URL("./test-changed.mjs", import.meta.url)),
          "--root",
          root,
        ]
      : args.slice(delimiter + 1);
  if (!command.length) throw new Error("Use --verify <sha> or -- <command> [arguments].");
  printRunContext(root, `record ${command.map((part) => JSON.stringify(part)).join(" ")}`);
  const result = await recordTestRun(root, command, { signal });
  if (result.path) console.log(`Wrote ${result.path}.`);
  return result.code;
}

if (isEntrypoint(import.meta.url)) {
  const { signal, close } = watchTestSignals();
  main(process.argv.slice(2), signal)
    .then(
      (code) => {
        process.exitCode = signal.aborted ? 1 : code;
        return code;
      },
      (error) => {
        if (error !== signal.reason) console.error(error.message);
        process.exitCode = 1;
      },
    )
    .finally(() => {
      if (signal.aborted) console.log(`INTERRUPTED: ${signal.reason}`);
      close();
    });
}
