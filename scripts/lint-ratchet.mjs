#!/usr/bin/env node
// Lint ratchet: findings may stay at the counts in lint-baseline.json but never grow, and a fix
// must lower the baseline in the same change. --diagnostics reads findings from a JSON file:
// [{ "file", "rule", "line", "column", "message" }].
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  carryRenames,
  compare,
  formatBaseline,
  parseBaseline,
  parseRenames,
  pickFiles,
  tally,
} from "./lint-ratchet/baseline.mjs";
import { reportLines, summaryLine } from "./lint-ratchet/report.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultBaselineFile = "lint-baseline.json";

export function parseArgs(argv) {
  const options = { baseline: defaultBaselineFile, update: false, files: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--baseline") options.baseline = argv[++index];
    else if (arg === "--diagnostics") options.diagnostics = argv[++index];
    else if (arg === "--base") options.base = argv[++index];
    else if (arg === "--update") options.update = true;
    else if (arg !== "--") options.files.push(arg);
  }
  return options;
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

function check(before, now, details) {
  const result = compare(before, now);
  const failed = result.added.length + result.stale.length > 0;
  const lines = [...reportLines(result, details), summaryLine(result, sum(now))];
  return { exitCode: failed ? 1 : 0, lines };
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

// input: { baseline, diagnostics, renames, files, update }. baseline is undefined when the file
// does not exist; --update then creates it, which is how the first baseline is cut.
export function evaluate(input) {
  const { counts, details } = tally(input.diagnostics);
  if (input.baseline === undefined) {
    if (!input.update) return fail(["lint ratchet: baseline file is missing; run with --update"]);
    return write(counts);
  }
  const carried = carryRenames(input.baseline.files, input.renames);
  if (input.files.length === 0) {
    return (input.update ? update : check)(carried, counts, details);
  }
  if (input.update) return fail(["lint ratchet: --update cannot be combined with a file list"]);
  return check(pickFiles(carried, input.files), pickFiles(counts, input.files), details);
}

function gitOutput(args) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.status === 0 ? result.stdout : undefined;
}

function readRenames(base) {
  const ref = base ?? gitOutput(["merge-base", "HEAD", "origin/main"])?.trim();
  if (!ref) return [];
  const output = gitOutput(["diff", "-M", "--name-status", "-z", ref]);
  if (output === undefined) throw new Error(`lint ratchet: git diff against ${ref} failed`);
  return parseRenames(output);
}

function readDiagnostics(file) {
  if (file === undefined) {
    throw new Error("lint ratchet: pass --diagnostics <file>; the oxlint runner is not wired yet");
  }
  return JSON.parse(readFileSync(path.resolve(root, file), "utf8"));
}

function readBaseline(file) {
  const resolved = path.resolve(root, file);
  return existsSync(resolved) ? parseBaseline(readFileSync(resolved, "utf8")) : undefined;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const outcome = evaluate({
    baseline: readBaseline(options.baseline),
    diagnostics: readDiagnostics(options.diagnostics),
    renames: readRenames(options.base),
    files: options.files,
    update: options.update,
  });
  if (outcome.write !== undefined)
    writeFileSync(path.resolve(root, options.baseline), outcome.write);
  for (const line of outcome.lines) process.stdout.write(`${line}\n`);
  process.exitCode = outcome.exitCode;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
