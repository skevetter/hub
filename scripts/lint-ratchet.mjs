#!/usr/bin/env node
// Lint ratchet: findings may stay at the counts in lint-baseline.json but never grow. A fix may
// leave the baseline higher; --update lowers it in a separate change. Findings come from oxlint.ratchet.json over the
// whole tree; --diagnostics reads them from a JSON file instead:
// [{ "file", "rule", "line", "column", "message" }].
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertFindings,
  carryRenames,
  compare,
  formatBaseline,
  parseBaseline,
  parseRenames,
  pickFiles,
  tally,
} from "./lint-ratchet/baseline.mjs";
import { collectDiagnostics } from "./lint-ratchet/collect.mjs";
import { raisedLines, reportLines, summaryLine } from "./lint-ratchet/report.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultBaselineFile = "lint-baseline.json";
const valueFlags = { "--baseline": "baseline", "--diagnostics": "diagnostics", "--base": "base" };

function readFiles(argv, start, options) {
  let index = start;
  while (index < argv.length && !argv[index].startsWith("--")) options.files.push(argv[index++]);
  if (index === start) throw new Error("lint ratchet: --files needs at least one path");
  return index;
}

function readFlag(argv, index, options) {
  const arg = argv[index];
  if (arg === "--update") {
    options.update = true;
    return index + 1;
  }
  if (arg === "--files") return readFiles(argv, index + 1, options);
  if (!Object.hasOwn(valueFlags, arg)) throw new Error(`lint ratchet: unknown argument ${arg}`);
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`lint ratchet: ${arg} needs a value`);
  }
  options[valueFlags[arg]] = value;
  return index + 2;
}

export function parseArgs(argv) {
  const options = { baseline: defaultBaselineFile, update: false, files: [] };
  let index = 0;
  while (index < argv.length) index = readFlag(argv, index, options);
  if (options.update && options.files.length > 0) {
    throw new Error("lint ratchet: --update cannot be combined with --files");
  }
  return options;
}

// Paths from the command line are relative to the working directory; findings use repo paths.
export function normalizeFiles(files, repoRoot, cwd) {
  return files.map((file) => {
    const relative = path.relative(repoRoot, path.resolve(cwd, file)).split(path.sep).join("/");
    if (relative === "" || relative === ".." || relative.startsWith("../")) {
      throw new Error(`lint ratchet: ${file} is outside the repository`);
    }
    return relative;
  });
}

function sum(counts) {
  let total = 0;
  for (const rules of Object.values(counts)) {
    for (const count of Object.values(rules)) total += Number(count);
  }
  return total;
}

function fail(lines) {
  return { exitCode: 1, lines };
}

// Only an increase fails. A moved file's new path must be in the baseline (a rename is carried by
// --update only), so main never lacks a path that has findings. raised lists counts above the
// comparison base's.
function check(before, now, details, raised = []) {
  const result = compare(before, now);
  const failed = result.added.length + raised.length > 0;
  const lines = [
    ...reportLines(result, details),
    ...raisedLines(raised),
    summaryLine(result, sum(now), raised.length),
  ];
  return { exitCode: failed ? 1 : 0, lines };
}

function raisedCounts(input) {
  if (input.previous === undefined) return [];
  const previous = carryRenames(input.previous, input.renames);
  const submitted = input.baseline.files;
  if (input.files.length === 0) return compare(previous, submitted).added;
  return compare(pickFiles(previous, input.files), pickFiles(submitted, input.files)).added;
}

function update(before, now, details) {
  const result = compare(before, now);
  if (result.added.length > 0) {
    const lines = reportLines({ added: result.added, stale: [] }, details);
    return fail([...lines, "lint ratchet: --update never raises a count; fix the findings above"]);
  }
  return write(now);
}

function write(now) {
  const lines = [`lint ratchet: baseline written (${sum(now)} finding(s))`];
  return { exitCode: 0, lines, write: formatBaseline(now) };
}

// input: { baseline, previous, diagnostics, renames, files, update }. files are repo paths.
// baseline is undefined when the file does not exist; --update then creates it, which is how the
// first baseline is cut. previous is the comparison base's baseline (undefined when it has none),
// which the committed baseline may not exceed.
export function evaluate(input) {
  if (input.update && input.files.length > 0) {
    return fail(["lint ratchet: --update cannot be combined with --files"]);
  }
  const { counts, details } = tally(input.diagnostics);
  if (input.baseline === undefined) {
    if (!input.update) return fail(["lint ratchet: baseline file is missing; run with --update"]);
    return write(counts);
  }
  if (input.update) {
    return update(carryRenames(input.baseline.files, input.renames), counts, details);
  }
  const raised = raisedCounts(input);
  if (input.files.length === 0) return check(input.baseline.files, counts, details, raised);
  const files = withRenameSources(input.files, input.renames);
  const wanted = pickFiles(input.baseline.files, files);
  return check(wanted, pickFiles(counts, files), details, raised);
}

// A moved file named by its new path also checks the old one, so the stale entry is reported
// with the --update hint instead of the move showing up as a bare new violation.
function withRenameSources(files, renames) {
  const named = new Set(files);
  return [...named, ...renames.filter((move) => named.has(move.to)).map((move) => move.from)];
}

function gitOutput(args, cwd) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.status === 0 ? result.stdout : undefined;
}

function commitOf(ref, cwd) {
  const args = ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`];
  return gitOutput(args, cwd)?.trim();
}

// The merge base keeps renames made upstream since the branch started out of the diff.
function mergeBaseWith(ref, commit, cwd) {
  const base = gitOutput(["merge-base", "HEAD", commit], cwd)?.trim();
  if (base === undefined) {
    throw new Error(
      `lint ratchet: no merge base with ${ref}; fetch more history (git fetch --unshallow)`,
    );
  }
  return base;
}

export function resolveBase(explicit, cwd = root) {
  for (const ref of explicit === undefined ? ["origin/main", "main"] : [explicit]) {
    const commit = commitOf(ref, cwd);
    if (commit !== undefined) return mergeBaseWith(ref, commit, cwd);
  }
  const reason =
    explicit === undefined ? "no origin/main or main" : `--base ${explicit} is not a commit`;
  throw new Error(`lint ratchet: ${reason}; pass --base <ref>`);
}

function readRenames(base) {
  const commit = resolveBase(base);
  const output = gitOutput(["diff", "-M", "--name-status", "-z", commit, "--"], root);
  if (output === undefined) throw new Error(`lint ratchet: git diff against ${commit} failed`);
  return parseRenames(output);
}

// The baseline as the comparison base had it; undefined when it had none or the file is not
// inside the repository.
function readPreviousBaseline(file, base) {
  const relative = path.relative(root, path.resolve(root, file)).split(path.sep).join("/");
  if (relative === ".." || relative.startsWith("../")) return undefined;
  const text = gitOutput(["show", `${resolveBase(base)}:${relative}`], root);
  return text === undefined ? undefined : parseBaseline(text).files;
}

async function readDiagnostics(file, files) {
  if (file === undefined) return collectDiagnostics(root, undefined, files);
  return assertFindings(JSON.parse(readFileSync(path.resolve(root, file), "utf8")));
}

function readBaseline(file) {
  const resolved = path.resolve(root, file);
  return existsSync(resolved) ? parseBaseline(readFileSync(resolved, "utf8")) : undefined;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const files = normalizeFiles(options.files, root, process.cwd());
  const outcome = evaluate({
    baseline: readBaseline(options.baseline),
    previous: readPreviousBaseline(options.baseline, options.base),
    diagnostics: await readDiagnostics(options.diagnostics, files.length > 0 ? files : undefined),
    renames: readRenames(options.base),
    files,
    update: options.update,
  });
  if (outcome.write !== undefined) {
    writeFileSync(path.resolve(root, options.baseline), outcome.write);
  }
  for (const line of outcome.lines) process.stdout.write(`${line}\n`);
  process.exitCode = outcome.exitCode;
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
