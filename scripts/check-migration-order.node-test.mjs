import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { checkMigrationOrder, git } from "./check-migration-order.mjs";

function entry(idx, when, name = `m${idx}`) {
  return { idx, when, tag: `${String(idx).padStart(4, "0")}_${name}` };
}

function writeDrizzle(cwd, entries) {
  rmSync(path.join(cwd, "drizzle"), { recursive: true, force: true });
  mkdirSync(path.join(cwd, "drizzle/meta"), { recursive: true });
  writeFileSync(path.join(cwd, "drizzle/meta/_journal.json"), JSON.stringify({ entries }));
  for (const each of entries) {
    writeFileSync(path.join(cwd, `drizzle/${each.tag}.sql`), `-- ${each.tag}\n`);
    const snapshot = `drizzle/meta/${String(each.idx).padStart(4, "0")}_snapshot.json`;
    writeFileSync(path.join(cwd, snapshot), "{}");
  }
}

function fixture(t, entries) {
  const cwd = mkdtempSync(path.join(tmpdir(), "migration-order-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeDrizzle(cwd, entries);
  return cwd;
}

// A repository whose `main` branch holds `entries`, checked out on a branch of its own.
function branched(t, entries) {
  const cwd = fixture(t, entries);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "user.name", "Test");
  commit(cwd);
  git(cwd, "checkout", "-q", "-b", "feature");
  return cwd;
}

function commit(cwd) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--no-verify", "-m", "change");
}

test("a journal in order passes", (t) => {
  const cwd = fixture(t, [entry(0, 10), entry(1, 20)]);
  assert.deepEqual(checkMigrationOrder(cwd), []);
});

test("a `when` out of order fails and names the entry", (t) => {
  const cwd = fixture(t, [entry(0, 20), entry(1, 10)]);
  const problems = checkMigrationOrder(cwd);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^0001_m1: .*db:rebase-migration/u);
});

test("a gap in idx, a missing snapshot and a stray .sql file fail", (t) => {
  const cwd = fixture(t, [entry(0, 10), entry(2, 20)]);
  rmSync(path.join(cwd, "drizzle/meta/0002_snapshot.json"));
  writeFileSync(path.join(cwd, "drizzle/0009_stray.sql"), "");
  assert.deepEqual(checkMigrationOrder(cwd), [
    "0002_m2: idx is 2, expected 1",
    "0002_m2: drizzle/meta/0002_snapshot.json is missing",
    "drizzle/0009_stray.sql: no journal entry",
  ]);
});

test("editing a migration that is on the base fails", (t) => {
  const cwd = branched(t, [entry(0, 10)]);
  writeFileSync(path.join(cwd, "drizzle/0000_m0.sql"), "drop table everything;\n");
  assert.deepEqual(checkMigrationOrder(cwd, "main"), [
    "0000_m0: already on main and changed or removed here",
  ]);
});

test("a branch entry older than one on the base fails", (t) => {
  const cwd = branched(t, [entry(0, 10)]);
  writeDrizzle(cwd, [entry(0, 10), entry(1, 20, "mine")]);
  commit(cwd);
  git(cwd, "checkout", "-q", "main");
  writeDrizzle(cwd, [entry(0, 10), entry(1, 30, "theirs")]);
  commit(cwd);
  git(cwd, "checkout", "-q", "feature");
  const problems = checkMigrationOrder(cwd, "main");
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^0001_mine: older than a migration on main/u);
});

test("a branch behind the base passes when it adds nothing", (t) => {
  const cwd = branched(t, [entry(0, 10)]);
  git(cwd, "checkout", "-q", "main");
  writeDrizzle(cwd, [entry(0, 10), entry(1, 30)]);
  commit(cwd);
  git(cwd, "checkout", "-q", "feature");
  assert.deepEqual(checkMigrationOrder(cwd, "main"), []);
});
