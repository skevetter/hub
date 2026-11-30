import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  carryRenames,
  compare,
  formatBaseline,
  parseBaseline,
  parseRenames,
  tally,
} from "./lint-ratchet/baseline.mjs";
import { evaluate, parseArgs } from "./lint-ratchet.mjs";

const PARAMS = "eslint(max-params)";
const DEPTH = "eslint(max-depth)";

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
  assert.deepEqual(tally(twice).counts, { "src/a.ts": { [PARAMS]: 1 } });
  const two = [finding("src/a.ts", PARAMS, 3), finding("src/a.ts", PARAMS, 9)];
  assert.deepEqual(tally(two).counts, { "src/a.ts": { [PARAMS]: 2 } });
});

test("writes the baseline sorted, without line numbers", () => {
  const text = formatBaseline({
    "src/b.ts": { [PARAMS]: 1 },
    "src/a.ts": { [PARAMS]: 2, [DEPTH]: 1 },
  });
  assert.deepEqual(Object.keys(JSON.parse(text).files), ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(Object.keys(JSON.parse(text).files["src/a.ts"]), [DEPTH, PARAMS]);
  assert.ok(text.endsWith("\n"));
  assert.deepEqual(parseBaseline(text).files["src/a.ts"], { [DEPTH]: 1, [PARAMS]: 2 });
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

test("fails as stale when a fix did not lower the baseline", () => {
  const outcome = run({ "src/a.ts": { [PARAMS]: 2 } }, [finding("src/a.ts", PARAMS)]);
  assert.equal(outcome.exitCode, 1);
  assert.match(
    outcome.lines[0],
    /src\/a\.ts: baseline is stale \[eslint\(max-params\)\] \(baseline 2, now 1\)/u,
  );
  assert.match(outcome.lines[1], /run node scripts\/lint-ratchet\.mjs --update/u);
  assert.equal(run({ "src/gone.ts": { [PARAMS]: 1 } }, []).exitCode, 1);
});

test("update lowers the baseline and drops cleared entries", () => {
  const files = { "src/a.ts": { [PARAMS]: 2 }, "src/b.ts": { [DEPTH]: 1 } };
  const outcome = run(files, [finding("src/a.ts", PARAMS)], { update: true });
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(parseBaseline(outcome.write).files, { "src/a.ts": { [PARAMS]: 1 } });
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
  assert.deepEqual(parseBaseline(created.write).files, { "src/a.ts": { [PARAMS]: 1 } });
});

test("carries a baseline entry to the new path of a moved file", () => {
  const files = { "src/old.ts": { [PARAMS]: 1 }, "src/other.ts": { [DEPTH]: 1 } };
  const renames = [{ from: "src/old.ts", to: "src/moved/new.ts" }];
  assert.deepEqual(carryRenames(files, renames), {
    "src/other.ts": { [DEPTH]: 1 },
    "src/moved/new.ts": { [PARAMS]: 1 },
  });
  const outcome = run(
    files,
    [finding("src/moved/new.ts", PARAMS), finding("src/other.ts", DEPTH)],
    {
      renames,
    },
  );
  assert.equal(outcome.exitCode, 0);
});

test("carrying a rename is a no-op once the baseline already uses the new path", () => {
  const files = { "src/moved/new.ts": { [PARAMS]: 1 } };
  const renames = [{ from: "src/old.ts", to: "src/moved/new.ts" }];
  assert.deepEqual(carryRenames(files, renames), files);
});

test("sums entries when a file is moved onto one that already has some", () => {
  const files = { "src/a.ts": { [PARAMS]: 1 }, "src/b.ts": { [PARAMS]: 2, [DEPTH]: 1 } };
  assert.deepEqual(carryRenames(files, [{ from: "src/a.ts", to: "src/b.ts" }]), {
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
      "--update",
      "--",
      "src/a.ts",
    ]),
    {
      baseline: "b.json",
      diagnostics: "d.json",
      base: "main",
      update: true,
      files: ["src/a.ts"],
    },
  );
  assert.equal(parseArgs([]).baseline, "lint-baseline.json");
});

test("the command cuts, checks and refuses to raise a baseline", () => {
  const dir = mkdtempSync(join(tmpdir(), "lint-ratchet-"));
  const baseline = join(dir, "baseline.json");
  const diagnostics = join(dir, "diagnostics.json");
  const cli = (...args) =>
    spawnSync(
      process.execPath,
      [
        "scripts/lint-ratchet.mjs",
        "--base",
        "HEAD",
        "--baseline",
        baseline,
        "--diagnostics",
        diagnostics,
        ...args,
      ],
      { encoding: "utf8" },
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
