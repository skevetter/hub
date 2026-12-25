#!/usr/bin/env node
// Regenerates the branch's migration on top of origin/main: drizzle/ is taken from main, then
// drizzle-kit generates the branch's change again, so it gets the next number and a new `when`.
// Run it after merging main, or in the middle of that merge (drizzle/ conflicts do not matter).
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkMigrationOrder, git, readJournal } from "./check-migration-order.mjs";

const BASE = "origin/main";
const BREAKPOINT = "--> statement-breakpoint";

function must(cwd, ...args) {
  const output = git(cwd, ...args);
  if (output === undefined) throw new Error(`git ${args.join(" ")} failed`);
  return output;
}

// Generating from a schema that lacks main's changes would write a migration that drops them.
function assertHasBase(cwd, merging) {
  const heads = merging ? ["HEAD", "MERGE_HEAD"] : ["HEAD"];
  if (heads.some((head) => git(cwd, "merge-base", "--is-ancestor", BASE, head) !== undefined)) {
    return;
  }
  throw new Error(`merge ${BASE} into this branch first`);
}

function generate(cwd, name, extra = []) {
  const bin = path.join(cwd, "node_modules/.bin/drizzle-kit");
  const result = spawnSync(bin, ["generate", "--name", name, ...extra], { cwd, stdio: "inherit" });
  if (result.status !== 0) throw new Error("drizzle-kit generate failed");
}

export function rebaseMigration(cwd, log = (line) => process.stdout.write(`${line}\n`)) {
  git(cwd, "fetch", "--quiet", "origin", "main");
  const merging = git(cwd, "rev-parse", "--verify", "--quiet", "MERGE_HEAD") !== undefined;
  if (!merging && must(cwd, "status", "--porcelain", "--", "drizzle") !== "") {
    throw new Error("commit or discard the changes under drizzle/ first");
  }
  const onBase = new Set(readJournal(cwd, BASE).map((entry) => entry.tag));
  // HEAD, not the working tree, so a half-merged journal does not matter.
  const own = readJournal(cwd, "HEAD").filter((entry) => !onBase.has(entry.tag));
  if (own.length === 0) {
    log("nothing to rebase");
    return;
  }
  assertHasBase(cwd, merging);
  const saved = own.map((entry) => must(cwd, "show", `HEAD:drizzle/${entry.tag}.sql`));
  must(cwd, "rm", "-r", "-q", "-f", "--cached", "drizzle");
  rmSync(path.join(cwd, "drizzle"), { recursive: true, force: true });
  must(cwd, "checkout", BASE, "--", "drizzle");

  // The schema already holds every change on the branch, so drizzle-kit can only write them as one
  // migration. Several are joined in their original order.
  const name = own[0].tag.replace(/^\d+_/u, "");
  const before = readJournal(cwd).length;
  generate(cwd, name);
  // A hand-written data migration leaves the schema as it was.
  if (readJournal(cwd).length === before) generate(cwd, name, ["--custom"]);
  const entry = readJournal(cwd)[before];
  if (entry === undefined) throw new Error("drizzle-kit generate wrote no migration");

  const file = path.join(cwd, "drizzle", `${entry.tag}.sql`);
  const generated = readFileSync(file, "utf8");
  const wanted = saved.map((sql) => sql.trimEnd()).join(`${BREAKPOINT}\n`);
  if (generated.trimEnd() !== wanted) {
    writeFileSync(file, saved.length === 1 ? saved[0] : `${wanted}\n`);
    log(`hand edits were kept in drizzle/${entry.tag}.sql; drizzle-kit had written:`);
    log(generated.trimEnd());
  }
  must(cwd, "add", "-A", "--", "drizzle");
  const problems = checkMigrationOrder(cwd, BASE);
  if (problems.length > 0) throw new Error(problems.join("; "));
  log(`${own.map((each) => each.tag).join(", ")} is now ${entry.tag}`);
}

if (import.meta.main) {
  try {
    rebaseMigration(process.cwd());
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
