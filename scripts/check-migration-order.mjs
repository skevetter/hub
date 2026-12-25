#!/usr/bin/env node
// Drizzle applies a journal entry only when its `when` is later than the newest applied one, so an
// entry out of order is skipped in production without an error. This fails such a journal. With a
// base ref (--base, or origin/main when it exists) it also fails a branch that edits a migration
// already on the base, or whose own migrations are not later than every one there.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export const REBASE_HINT = "run `npm run db:rebase-migration`";
const JOURNAL = "drizzle/meta/_journal.json";
// Committed without a snapshot before this check existed.
const WITHOUT_SNAPSHOT = new Set(["0038_colossal_landau"]);

export function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : undefined;
}

export function readJournal(cwd, ref) {
  const text =
    ref === undefined
      ? readFileSync(path.join(cwd, JOURNAL), "utf8")
      : git(cwd, "show", `${ref}:${JOURNAL}`);
  return text === undefined ? [] : JSON.parse(text).entries;
}

function missingFiles(cwd, entry) {
  const snapshot = `drizzle/meta/${String(entry.idx).padStart(4, "0")}_snapshot.json`;
  const expected = [`drizzle/${entry.tag}.sql`];
  if (!WITHOUT_SNAPSHOT.has(entry.tag)) expected.push(snapshot);
  return expected
    .filter((file) => !existsSync(path.join(cwd, file)))
    .map((file) => `${entry.tag}: ${file} is missing`);
}

function shapeProblems(cwd, entries) {
  const problems = [];
  const tags = new Set(entries.map((entry) => entry.tag));
  let previous;
  for (const [position, entry] of entries.entries()) {
    if (entry.idx !== position) {
      problems.push(`${entry.tag}: idx is ${entry.idx}, expected ${position}`);
    }
    if (previous !== undefined && entry.when <= previous.when) {
      problems.push(`${entry.tag}: \`when\` is not later than ${previous.tag}; ${REBASE_HINT}`);
    }
    previous = entry;
    problems.push(...missingFiles(cwd, entry));
  }
  for (const file of readdirSync(path.join(cwd, "drizzle"))) {
    if (file.endsWith(".sql") && !tags.has(file.slice(0, -".sql".length))) {
      problems.push(`drizzle/${file}: no journal entry`);
    }
  }
  return problems;
}

// What the branch may not change is what the base had when the branch last took it (the merge
// base). What its own entries must be later than is everything on the base now.
function baseProblems(cwd, entries, base) {
  const mergeBase = git(cwd, "merge-base", "HEAD", base)?.trim();
  if (mergeBase === undefined) return [`no merge base with ${base}; fetch more history`];
  const problems = [];
  const current = new Map(entries.map((entry) => [entry.tag, entry]));
  for (const entry of readJournal(cwd, mergeBase)) {
    const file = `drizzle/${entry.tag}.sql`;
    const sql = path.join(cwd, file);
    const unchanged =
      JSON.stringify(current.get(entry.tag)) === JSON.stringify(entry) &&
      existsSync(sql) &&
      readFileSync(sql, "utf8") === git(cwd, "show", `${mergeBase}:${file}`);
    if (!unchanged) problems.push(`${entry.tag}: already on ${base} and changed or removed here`);
  }
  const onBase = readJournal(cwd, base);
  const known = new Set(onBase.map((entry) => entry.tag));
  const newest = Math.max(0, ...onBase.map((entry) => entry.when));
  for (const entry of entries) {
    if (!known.has(entry.tag) && entry.when <= newest) {
      problems.push(`${entry.tag}: older than a migration on ${base}; ${REBASE_HINT}`);
    }
  }
  return problems;
}

export function checkMigrationOrder(cwd, base) {
  const entries = readJournal(cwd);
  const problems = shapeProblems(cwd, entries);
  return base === undefined ? problems : [...problems, ...baseProblems(cwd, entries, base)];
}

function defaultBase(cwd) {
  return git(cwd, "merge-base", "HEAD", "origin/main") === undefined ? undefined : "origin/main";
}

function parseBase(argv, cwd) {
  if (argv.length === 0) return defaultBase(cwd);
  if (argv.length === 2 && argv[0] === "--base") return argv[1];
  throw new Error("usage: check-migration-order.mjs [--base <ref>]");
}

if (import.meta.main) {
  try {
    const cwd = process.cwd();
    const problems = checkMigrationOrder(cwd, parseBase(process.argv.slice(2), cwd));
    for (const problem of problems) process.stderr.write(`${problem}\n`);
    process.exitCode = problems.length === 0 ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
