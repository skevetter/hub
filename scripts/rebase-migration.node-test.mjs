import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { git, readJournal } from "./check-migration-order.mjs";
import { rebaseMigration } from "./rebase-migration.mjs";

// Writes the next entry the way drizzle-kit does, with a fixed statement and a later `when`.
const FAKE_DRIZZLE_KIT = `#!/usr/bin/env node
const fs = require("node:fs");
const file = "drizzle/meta/_journal.json";
const journal = JSON.parse(fs.readFileSync(file, "utf8"));
const idx = journal.entries.length;
const number = String(idx).padStart(4, "0");
const tag = number + "_" + process.argv[process.argv.indexOf("--name") + 1];
journal.entries.push({ idx, when: 100 + idx, tag });
fs.writeFileSync(file, JSON.stringify(journal));
fs.writeFileSync("drizzle/" + tag + ".sql", "create table generated ();\\n");
fs.writeFileSync("drizzle/meta/" + number + "_snapshot.json", "{}");
`;

function write(cwd, file, text) {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
}

function addMigration(cwd, when, name, sql) {
  const entries = readJournal(cwd);
  const idx = entries.length;
  const tag = `${String(idx).padStart(4, "0")}_${name}`;
  entries.push({ idx, when, tag });
  write(cwd, "drizzle/meta/_journal.json", JSON.stringify({ entries }));
  write(cwd, `drizzle/${tag}.sql`, sql);
  write(cwd, `drizzle/meta/${String(idx).padStart(4, "0")}_snapshot.json`, "{}");
}

function commit(cwd) {
  git(cwd, "add", "-A", "drizzle");
  git(cwd, "commit", "-q", "--no-verify", "-m", "change");
}

// A clone whose branch and whose origin/main have each added a migration numbered 0001.
function fixture(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), "rebase-migration-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "user.name", "Test");
  write(cwd, "node_modules/.bin/drizzle-kit", FAKE_DRIZZLE_KIT);
  chmodSync(path.join(cwd, "node_modules/.bin/drizzle-kit"), 0o755);
  write(cwd, "drizzle/meta/_journal.json", JSON.stringify({ entries: [] }));
  addMigration(cwd, 10, "first", "create table first ();\n");
  commit(cwd);
  git(cwd, "checkout", "-q", "-b", "feature");
  addMigration(cwd, 20, "mine", "create table mine ();\n-- by hand\n");
  commit(cwd);
  git(cwd, "checkout", "-q", "main");
  addMigration(cwd, 30, "theirs", "create table theirs ();\n");
  commit(cwd);
  git(cwd, "update-ref", "refs/remotes/origin/main", "main");
  git(cwd, "checkout", "-q", "feature");
  return cwd;
}

test("a branch without main is told to merge it first", (t) => {
  assert.throws(() => rebaseMigration(fixture(t), () => {}), /merge origin\/main/u);
});

test("during a conflicted merge the branch's migration moves on top of main's", (t) => {
  const cwd = fixture(t);
  git(cwd, "merge", "--no-edit", "origin/main");
  const lines = [];
  rebaseMigration(cwd, (line) => lines.push(line));
  assert.deepEqual(
    readJournal(cwd).map((entry) => entry.tag),
    ["0000_first", "0001_theirs", "0002_mine"],
  );
  assert.equal(
    readFileSync(path.join(cwd, "drizzle/0002_mine.sql"), "utf8"),
    "create table mine ();\n-- by hand\n",
  );
  assert.match(lines.join("\n"), /hand edits were kept/u);
  assert.equal(git(cwd, "diff", "--name-only", "--diff-filter=U"), "");
});

test("a branch with no migration of its own has nothing to rebase", (t) => {
  const cwd = fixture(t);
  git(cwd, "checkout", "-q", "main");
  const lines = [];
  rebaseMigration(cwd, (line) => lines.push(line));
  assert.deepEqual(lines, ["nothing to rebase"]);
});
