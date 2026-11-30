import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertFindings,
  carryRenames,
  compare,
  formatBaseline,
  parseBaseline,
  parseRenames,
  tally,
} from "./lint-ratchet/baseline.mjs";
import { evaluate, normalizeFiles, parseArgs, resolveBase } from "./lint-ratchet.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(repoRoot, "scripts", "lint-ratchet.mjs");
const PARAMS = "eslint(max-params)";
const DEPTH = "eslint(max-depth)";

function plain(value) {
  return structuredClone(value);
}

function carry(files, renames) {
  return plain(carryRenames(files, renames));
}

function finding(file, rule, line = 1, message = "too much") {
  return { file, rule, line, column: 1, message };
}

function baselineOf(files) {
  return parseBaseline(formatBaseline(files));
}

function run(baselineFiles, diagnostics, extra = {}) {
  return evaluate({
    baseline: baselineFiles === undefined ? undefined : baselineOf(baselineFiles),
    diagnostics,
    renames: [],
    files: [],
    update: false,
    ...extra,
  });
}

test("counts a finding seen by both tsconfig groups once", () => {
  const twice = [finding("src/a.ts", PARAMS, 3), finding("src/a.ts", PARAMS, 3)];
  assert.deepEqual(plain(tally(twice).counts), { "src/a.ts": { [PARAMS]: 1 } });
  const two = [finding("src/a.ts", PARAMS, 3), finding("src/a.ts", PARAMS, 9)];
  assert.deepEqual(plain(tally(two).counts), { "src/a.ts": { [PARAMS]: 2 } });
});

test("writes the baseline sorted, without line numbers", () => {
  const text = formatBaseline({
    "src/b.ts": { [PARAMS]: 1 },
    "src/a.ts": { [PARAMS]: 2, [DEPTH]: 1 },
  });
  assert.deepEqual(Object.keys(JSON.parse(text).files), ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(Object.keys(JSON.parse(text).files["src/a.ts"]), [DEPTH, PARAMS]);
  assert.ok(text.endsWith("\n"));
  assert.deepEqual(plain(parseBaseline(text).files["src/a.ts"]), { [DEPTH]: 1, [PARAMS]: 2 });
});

test("rejects a malformed baseline", () => {
  assert.throws(() => parseBaseline("{"), /not valid JSON/u);
  assert.throws(() => parseBaseline('{"version":2,"files":{}}'), /expected/u);
  assert.throws(() => parseBaseline('{"version":1,"files":{"a.ts":{"r":0}}}'), /positive integer/u);
  assert.throws(
    () => parseBaseline('{"version":1,"files":{"a.ts":{"r":1.5}}}'),
    /positive integer/u,
  );
  assert.throws(() => parseBaseline('{"version":1,"files":{"a.ts":[]}}'), /map rules to counts/u);
});

test("passes when the counts match the baseline", () => {
  const outcome = run({ "src/a.ts": { [PARAMS]: 1 } }, [finding("src/a.ts", PARAMS)]);
  assert.equal(outcome.exitCode, 0);
  assert.match(outcome.lines.at(-1), /ok \(1 finding/u);
});

test("fails on a file the baseline does not list and prints its lines", () => {
  const outcome = run({}, [finding("src/new.ts", PARAMS, 12, "7 parameters")]);
  assert.equal(outcome.exitCode, 1);
  assert.equal(
    outcome.lines[0],
    "src/new.ts:12:1: new violation [eslint(max-params)] (baseline 0, now 1): 7 parameters",
  );
});

test("fails on a new rule in a listed file and on a higher count", () => {
  const files = { "src/a.ts": { [PARAMS]: 1 } };
  assert.equal(run(files, [finding("src/a.ts", PARAMS), finding("src/a.ts", DEPTH)]).exitCode, 1);
  const higher = run(files, [finding("src/a.ts", PARAMS, 1), finding("src/a.ts", PARAMS, 8)]);
  assert.equal(higher.exitCode, 1);
  assert.equal(higher.lines.filter((line) => line.includes("new violation")).length, 2);
});

test("passes and reports when a fix did not lower the baseline", () => {
  const outcome = run({ "src/a.ts": { [PARAMS]: 2 } }, [finding("src/a.ts", PARAMS)]);
  assert.equal(outcome.exitCode, 0);
  assert.match(
    outcome.lines[0],
    /src\/a\.ts: baseline can be lowered \[eslint\(max-params\)\] \(baseline 2, now 1\)/u,
  );
  assert.match(outcome.lines[1], /node scripts\/lint-ratchet\.mjs --update lowers the baseline/u);
  assert.match(
    outcome.lines.at(-1),
    /ok \(1 finding\(s\) held by the baseline, 1 entries can be lowered\)/u,
  );
  assert.equal(run({ "src/gone.ts": { [PARAMS]: 1 } }, []).exitCode, 0);
});

test("update lowers the baseline and drops cleared entries", () => {
  const files = { "src/a.ts": { [PARAMS]: 2 }, "src/b.ts": { [DEPTH]: 1 } };
  const outcome = run(files, [finding("src/a.ts", PARAMS)], { update: true });
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(plain(parseBaseline(outcome.write).files), { "src/a.ts": { [PARAMS]: 1 } });
});

test("update refuses to raise a count or add an entry", () => {
  const files = { "src/a.ts": { [PARAMS]: 1 } };
  const raise = run(files, [finding("src/a.ts", PARAMS, 1), finding("src/a.ts", PARAMS, 2)], {
    update: true,
  });
  assert.equal(raise.exitCode, 1);
  assert.equal(raise.write, undefined);
  assert.ok(raise.lines.some((line) => line.includes("never raises a count")));
  const added = run(files, [finding("src/a.ts", PARAMS), finding("src/n.ts", DEPTH)], {
    update: true,
  });
  assert.equal(added.exitCode, 1);
  assert.equal(added.write, undefined);
});

test("a missing baseline fails a check and is created by update", () => {
  assert.equal(run(undefined, []).exitCode, 1);
  const created = run(undefined, [finding("src/a.ts", PARAMS)], { update: true });
  assert.equal(created.exitCode, 0);
  assert.deepEqual(plain(parseBaseline(created.write).files), { "src/a.ts": { [PARAMS]: 1 } });
});

test("carries a baseline entry to the new path of a moved file", () => {
  const files = { "src/old.ts": { [PARAMS]: 1 }, "src/other.ts": { [DEPTH]: 1 } };
  const renames = [{ from: "src/old.ts", to: "src/moved/new.ts" }];
  assert.deepEqual(carry(files, renames), {
    "src/other.ts": { [DEPTH]: 1 },
    "src/moved/new.ts": { [PARAMS]: 1 },
  });
  const now = [finding("src/moved/new.ts", PARAMS), finding("src/other.ts", DEPTH)];
  const updated = run(files, now, { renames, update: true });
  assert.equal(updated.exitCode, 0);
  assert.deepEqual(plain(parseBaseline(updated.write).files), carry(files, renames));
});

test("a check does not carry renames: the committed baseline must use current paths", () => {
  const files = { "src/old.ts": { [PARAMS]: 1 } };
  const renames = [{ from: "src/old.ts", to: "src/moved/new.ts" }];
  const outcome = run(files, [finding("src/moved/new.ts", PARAMS)], { renames });
  assert.equal(outcome.exitCode, 1);
  assert.ok(outcome.lines.some((line) => line.includes("new violation")));
  assert.ok(outcome.lines.some((line) => line.includes("baseline can be lowered")));
});

test("a moved file named by its new path also reports its stale old entry", () => {
  const files = { "src/old.ts": { [PARAMS]: 1 } };
  const renames = [{ from: "src/old.ts", to: "src/new.ts" }];
  const outcome = run(files, [finding("src/new.ts", PARAMS)], { renames, files: ["src/new.ts"] });
  assert.equal(outcome.exitCode, 1);
  assert.ok(outcome.lines.some((line) => line.includes("src/old.ts: baseline can be lowered")));
  assert.ok(outcome.lines.some((line) => line.includes("--update")));
});

test("fails when the committed baseline is higher than the base's", () => {
  const previous = baselineOf({ "src/a.ts": { [PARAMS]: 1 } }).files;
  const now = [finding("src/a.ts", PARAMS, 1), finding("src/a.ts", PARAMS, 2)];
  const raised = run({ "src/a.ts": { [PARAMS]: 2 } }, now, { previous });
  assert.equal(raised.exitCode, 1);
  assert.match(
    raised.lines[0],
    /src\/a\.ts: baseline was raised \[eslint\(max-params\)\] \(base 1, now 2\)/u,
  );
  const added = run(
    { "src/a.ts": { [PARAMS]: 1 }, "src/n.ts": { [DEPTH]: 1 } },
    [finding("src/a.ts", PARAMS), finding("src/n.ts", DEPTH)],
    { previous },
  );
  assert.equal(added.exitCode, 1);
  assert.equal(run({ "src/a.ts": { [PARAMS]: 2 } }, now).exitCode, 0);
});

test("a lowered or equal baseline passes against the base's, also across a rename", () => {
  const previous = baselineOf({ "src/old.ts": { [PARAMS]: 2 }, "src/b.ts": { [DEPTH]: 1 } }).files;
  const renames = [{ from: "src/old.ts", to: "src/new.ts" }];
  const now = [finding("src/new.ts", PARAMS), finding("src/b.ts", DEPTH)];
  const files = { "src/new.ts": { [PARAMS]: 1 }, "src/b.ts": { [DEPTH]: 1 } };
  assert.equal(run(files, now, { previous, renames }).exitCode, 0);
  const grown = run(
    { ...files, "src/new.ts": { [PARAMS]: 3 } },
    [...now, finding("src/new.ts", PARAMS, 5), finding("src/new.ts", PARAMS, 6)],
    { previous, renames },
  );
  assert.equal(grown.exitCode, 1);
});

test("carrying a rename is a no-op once the baseline already uses the new path", () => {
  const files = { "src/moved/new.ts": { [PARAMS]: 1 } };
  const renames = [{ from: "src/old.ts", to: "src/moved/new.ts" }];
  assert.deepEqual(carry(files, renames), files);
});

test("sums entries when a file is moved onto one that already has some", () => {
  const files = { "src/a.ts": { [PARAMS]: 1 }, "src/b.ts": { [PARAMS]: 2, [DEPTH]: 1 } };
  assert.deepEqual(carry(files, [{ from: "src/a.ts", to: "src/b.ts" }]), {
    "src/b.ts": { [PARAMS]: 3, [DEPTH]: 1 },
  });
});

test("reads renames from git name-status output", () => {
  const output = [
    "M",
    "src/m.ts",
    "R100",
    "src/a.ts",
    "src/b.ts",
    "A",
    "src/n.ts",
    "R087",
    "x y.ts",
    "z.ts",
    "",
  ].join("\0");
  assert.deepEqual(parseRenames(output), [
    { from: "src/a.ts", to: "src/b.ts" },
    { from: "x y.ts", to: "z.ts" },
  ]);
  assert.deepEqual(parseRenames(""), []);
});

test("a file list limits the check to those files", () => {
  const files = { "src/a.ts": { [PARAMS]: 1 }, "src/b.ts": { [PARAMS]: 1 } };
  const now = [
    finding("src/a.ts", PARAMS),
    finding("src/b.ts", PARAMS, 1),
    finding("src/b.ts", PARAMS, 2),
  ];
  assert.equal(run(files, now, { files: ["src/a.ts"] }).exitCode, 0);
  assert.equal(run(files, now, { files: ["src/b.ts"] }).exitCode, 1);
  assert.equal(run(files, now, { files: ["src/a.ts"], update: true }).exitCode, 1);
});

test("compare reports each rule on its own", () => {
  const result = compare({ "a.ts": { x: 2, y: 1 } }, { "a.ts": { x: 1, y: 1, z: 1 } });
  assert.deepEqual(result.added, [{ file: "a.ts", rule: "z", was: 0, is: 1 }]);
  assert.deepEqual(result.stale, [{ file: "a.ts", rule: "x", was: 2, is: 1 }]);
});

test("reads the command line", () => {
  assert.deepEqual(
    parseArgs([
      "--baseline",
      "b.json",
      "--diagnostics",
      "d.json",
      "--base",
      "main",
      "--files",
      "src/a.ts",
      "src/b.ts",
    ]),
    {
      baseline: "b.json",
      diagnostics: "d.json",
      base: "main",
      update: false,
      files: ["src/a.ts", "src/b.ts"],
    },
  );
  assert.equal(parseArgs([]).baseline, "lint-baseline.json");
});

test("rejects --update with --files while reading the arguments", () => {
  assert.throws(() => parseArgs(["--update", "--files", "a.ts"]), /cannot be combined/u);
  assert.throws(() => parseArgs(["--files", "a.ts", "--update"]), /cannot be combined/u);
});

test("rejects a bare --files, a missing value and unknown arguments", () => {
  assert.throws(() => parseArgs(["--files"]), /needs at least one path/u);
  assert.throws(() => parseArgs(["--files", "--update"]), /needs at least one path/u);
  assert.throws(() => parseArgs(["--baseline"]), /needs a value/u);
  assert.throws(() => parseArgs(["--base", "--update"]), /needs a value/u);
  assert.throws(() => parseArgs(["src/a.ts"]), /unknown argument/u);
  assert.throws(() => parseArgs(["--basline", "x"]), /unknown argument/u);
});

test("turns command line paths into repo paths", () => {
  const repo = resolve("/repo");
  const inScripts = resolve("/repo/scripts");
  assert.deepEqual(normalizeFiles(["./scripts/a.mjs", "a.mjs"], repo, inScripts), [
    "scripts/scripts/a.mjs",
    "scripts/a.mjs",
  ]);
  assert.deepEqual(normalizeFiles([resolve("/repo/src/b.ts")], repo, inScripts), ["src/b.ts"]);
  assert.deepEqual(normalizeFiles(["..fixtures/a.mjs"], repo, repo), ["..fixtures/a.mjs"]);
  assert.throws(
    () => normalizeFiles(["../../outside.ts"], repo, inScripts),
    /outside the repository/u,
  );
  assert.throws(() => normalizeFiles(["."], repo, repo), /outside the repository/u);
});

test("keeps findings in files named like object properties", () => {
  const names = ["__proto__", "constructor", "toString"];
  const found = names.map((name) => finding(name, "__proto__"));
  const one = () => Object.fromEntries([["__proto__", 1]]);
  const files = Object.fromEntries(names.map((name) => [name, one()]));
  assert.deepEqual(Object.keys(tally(found).counts), names);
  assert.equal(run({}, found).exitCode, 1);
  assert.equal(run(files, found).exitCode, 0);
  assert.deepEqual(
    Object.keys(parseBaseline(formatBaseline(files)).files).sort(),
    [...names].sort(),
  );
  assert.equal(run(files, []).exitCode, 0);
});

test("overlapping renames do not depend on their order", () => {
  const files = { "a.ts": { [PARAMS]: 1 }, "b.ts": { [DEPTH]: 1 } };
  const pairs = [
    { from: "a.ts", to: "b.ts" },
    { from: "b.ts", to: "c.ts" },
  ];
  const expected = { "b.ts": { [PARAMS]: 1 }, "c.ts": { [DEPTH]: 1 } };
  assert.deepEqual(carry(files, pairs), expected);
  assert.deepEqual(carry(files, pairs.toReversed()), expected);
});

test("accepts only an array of complete findings", () => {
  assert.deepEqual(assertFindings([finding("a.ts", PARAMS)]).length, 1);
  assert.throws(() => assertFindings(""), /must be a JSON array/u);
  assert.throws(() => assertFindings({}), /must be a JSON array/u);
  assert.throws(() => assertFindings([finding("a.ts", PARAMS), { file: "b.ts" }]), /finding 1/u);
  assert.throws(() => assertFindings([{ ...finding("a.ts", PARAMS), line: "3" }]), /finding 0/u);
});

function gitIn(dir, ...args) {
  const id = {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  };
  const result = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, ...id },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("a ref without a merge base is reported, not replaced by another ref", () => {
  const dir = mkdtempSync(join(tmpdir(), "lint-ratchet-base-"));
  try {
    gitIn(dir, "init", "-q", "-b", "main");
    gitIn(dir, "commit", "-q", "--allow-empty", "-m", "one");
    const first = gitIn(dir, "rev-parse", "HEAD");
    gitIn(dir, "commit", "-q", "--allow-empty", "-m", "two");
    assert.equal(resolveBase(undefined, dir), gitIn(dir, "rev-parse", "HEAD"));
    assert.equal(resolveBase("HEAD~1", dir), first);
    gitIn(dir, "checkout", "-q", "--orphan", "other");
    gitIn(dir, "commit", "-q", "--allow-empty", "-m", "unrelated");
    assert.throws(() => resolveBase("main", dir), /no merge base with main/u);
    assert.throws(() => resolveBase(undefined, dir), /no merge base with main/u);
    gitIn(dir, "branch", "-f", "main", "HEAD");
    gitIn(dir, "update-ref", "refs/remotes/origin/main", first);
    assert.throws(() => resolveBase(undefined, dir), /no merge base with origin\/main/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolves the comparison base to a commit", () => {
  assert.match(resolveBase("HEAD"), /^[0-9a-f]{40}$/u);
  assert.throws(() => resolveBase("AGENTS.md"), /is not a commit/u);
  assert.throws(() => resolveBase("no-such-ref"), /is not a commit/u);
});

test("the command cuts, checks and refuses to raise a baseline", () => {
  const dir = mkdtempSync(join(tmpdir(), "lint-ratchet-"));
  const baseline = join(dir, "baseline.json");
  const diagnostics = join(dir, "diagnostics.json");
  const cli = (...args) =>
    spawnSync(
      process.execPath,
      [script, "--base", "HEAD", "--baseline", baseline, "--diagnostics", diagnostics, ...args],
      { encoding: "utf8", cwd: repoRoot },
    );
  try {
    writeFileSync(diagnostics, JSON.stringify([finding("src/a.ts", PARAMS, 4, "5 parameters")]));
    assert.equal(cli().status, 1);
    assert.equal(cli("--update").status, 0);
    assert.deepEqual(JSON.parse(readFileSync(baseline, "utf8")).files, {
      "src/a.ts": { [PARAMS]: 1 },
    });
    assert.equal(cli().status, 0);
    writeFileSync(
      diagnostics,
      JSON.stringify([finding("src/a.ts", PARAMS, 4), finding("src/a.ts", PARAMS, 9)]),
    );
    const failed = cli();
    assert.equal(failed.status, 1);
    assert.match(failed.stdout, /src\/a\.ts:9:1: new violation/u);
    assert.equal(cli("--update").status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function cliIn(dir) {
  return (args, options = {}) =>
    spawnSync(process.execPath, [script, "--base", "HEAD", ...args], {
      encoding: "utf8",
      cwd: dir,
      ...options,
    });
}

test("a symlinked invocation still runs the check", () => {
  const dir = mkdtempSync(join(tmpdir(), "lint-ratchet-link-"));
  const diagnostics = join(dir, "diagnostics.json");
  const link = join(dir, "ratchet.mjs");
  try {
    writeFileSync(diagnostics, JSON.stringify([finding("src/a.ts", PARAMS)]));
    symlinkSync(script, link);
    const result = spawnSync(
      process.execPath,
      [link, "--base", "HEAD", "--baseline", join(dir, "none.json"), "--diagnostics", diagnostics],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    assert.match(result.stdout, /baseline file is missing/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--files accepts paths relative to the working directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "lint-ratchet-files-"));
  const baseline = join(dir, "baseline.json");
  const diagnostics = join(dir, "diagnostics.json");
  const ratchet = cliIn(join(repoRoot, "scripts"));
  const common = ["--baseline", baseline, "--diagnostics", diagnostics];
  try {
    writeFileSync(baseline, formatBaseline({}));
    writeFileSync(diagnostics, JSON.stringify([finding("scripts/a.mjs", PARAMS)]));
    for (const file of ["scripts/a.mjs", "./scripts/a.mjs", join(repoRoot, "scripts", "a.mjs")]) {
      assert.equal(ratchet([...common, "--files", file], { cwd: repoRoot }).status, 1, file);
    }
    assert.equal(ratchet([...common, "--files", "a.mjs"]).status, 1);
    assert.equal(ratchet([...common, "--files", "b.mjs"]).status, 0);
    assert.equal(ratchet([...common, "--files"]).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--update with --files writes nothing, even without a baseline", () => {
  const dir = mkdtempSync(join(tmpdir(), "lint-ratchet-nowrite-"));
  const baseline = join(dir, "baseline.json");
  const diagnostics = join(dir, "diagnostics.json");
  try {
    writeFileSync(diagnostics, JSON.stringify([finding("scripts/a.mjs", PARAMS)]));
    const result = cliIn(repoRoot)([
      "--baseline",
      baseline,
      "--diagnostics",
      diagnostics,
      "--update",
      "--files",
      "scripts/a.mjs",
    ]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--update cannot be combined with --files/u);
    assert.throws(() => readFileSync(baseline), /ENOENT/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid findings stop the command and leave the baseline unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "lint-ratchet-invalid-"));
  const baseline = join(dir, "baseline.json");
  const diagnostics = join(dir, "diagnostics.json");
  const text = formatBaseline({ "src/a.ts": { [PARAMS]: 1 } });
  try {
    writeFileSync(baseline, text);
    for (const bad of ['""', "{}", '[{"file":"a.ts"}]', "not json"]) {
      writeFileSync(diagnostics, bad);
      const result = cliIn(repoRoot)([
        "--baseline",
        baseline,
        "--diagnostics",
        diagnostics,
        "--update",
      ]);
      assert.equal(result.status, 2, bad);
      assert.equal(readFileSync(baseline, "utf8"), text);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
