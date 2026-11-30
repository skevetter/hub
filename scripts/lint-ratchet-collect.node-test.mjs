import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  RATCHET_CONFIG,
  SCOPES,
  collectDiagnostics,
  dropTypedRules,
  inlineDisableFindings,
  oxlintArgs,
  parseOxlintJson,
} from "./lint-ratchet/collect.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const oxlintOutput = {
  diagnostics: [
    {
      message: "Too many parameters",
      code: "eslint(max-params)",
      filename: "src/a.ts",
      labels: [{ span: { offset: 1, length: 2, line: 7, column: 3 } }],
    },
    {
      message: "Unsafe call",
      code: "typescript(no-unsafe-call)",
      filename: "scripts/b.mjs",
      labels: [{ span: { line: 2, column: 1 } }],
    },
    { message: "Parse error", filename: "src/broken.ts" },
    { message: "No file", code: "eslint(x)" },
  ],
};

async function inTempRepo(run) {
  const dir = mkdtempSync(join(tmpdir(), "lint-ratchet-collect-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: dir });
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function write(dir, file, text) {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), text);
}

function fakeOxlint(dir, { exit, stdout, stderr = "" }) {
  const bin = join(dir, "node_modules", ".bin", "oxlint");
  write(dir, "out.json", stdout);
  write(dir, "err.txt", stderr);
  write(
    dir,
    "node_modules/.bin/oxlint",
    `#!/bin/sh\ncat "${dir}/out.json"\ncat "${dir}/err.txt" >&2\nexit ${exit}\n`,
  );
  chmodSync(bin, 0o755);
}

test("turns oxlint JSON into findings", () => {
  assert.deepEqual(parseOxlintJson(JSON.stringify(oxlintOutput)), [
    {
      file: "src/a.ts",
      rule: "eslint(max-params)",
      line: 7,
      column: 3,
      message: "Too many parameters",
    },
    {
      file: "scripts/b.mjs",
      rule: "typescript(no-unsafe-call)",
      line: 2,
      column: 1,
      message: "Unsafe call",
    },
    { file: "src/broken.ts", rule: "oxlint(unknown)", line: 0, column: 0, message: "Parse error" },
  ]);
});

test("drops type-aware rules for plain JavaScript only", () => {
  const found = parseOxlintJson(JSON.stringify(oxlintOutput));
  assert.deepEqual(
    dropTypedRules(found).map((item) => item.rule),
    ["eslint(max-params)", "oxlint(unknown)"],
  );
});

test("runs the ratchet config with the scope's tsconfig and JSON output", () => {
  const node = SCOPES.find((scope) => scope.name === "node");
  assert.deepEqual(oxlintArgs(node, ["src"]).slice(0, 4), [
    "-c",
    RATCHET_CONFIG,
    "--tsconfig",
    "tsconfig.json",
  ]);
  assert.ok(oxlintArgs(node, ["src"]).includes("**/*.tsx"));
  assert.deepEqual(oxlintArgs(node, ["src"]).slice(-3), ["-f", "json", "src"]);
  for (const scope of SCOPES.filter((item) => item.typed !== false)) {
    const args = oxlintArgs(scope, []).join(" ");
    assert.match(
      args,
      /--ignore-pattern \*\*\/\*\.mjs --ignore-pattern \*\*\/\*\.cjs/u,
      scope.name,
    );
  }
  assert.deepEqual(
    SCOPES.map((scope) => scope.name),
    ["node", "start", "e2e", "javascript"],
  );
  assert.equal(
    SCOPES.find((scope) => scope.name === "javascript").args.includes("--tsconfig"),
    false,
  );
});

test("scans tracked and new source files, not generated or unrelated ones", async () => {
  await inTempRepo((dir) => {
    write(dir, "src/a.ts", "// @ts-ignore\n");
    write(dir, "src/routeTree.gen.ts", "// @ts-nocheck\n");
    write(dir, "e2e/b.spec.ts", "// eslint-disable-next-line\n");
    write(dir, "scripts/c.mjs", "// oxlint-disable-next-line\n");
    write(dir, "docs/example.ts", "// @ts-ignore\n");
    write(dir, "node_modules/x/index.ts", "// @ts-ignore\n");
    write(dir, ".gitignore", "node_modules/\n");
    write(dir, "vite.config.ts", "// @ts-ignore\n");
    spawnSync("git", ["add", "src/a.ts"], { cwd: dir });
    assert.deepEqual(
      inlineDisableFindings(dir)
        .map((item) => item.file)
        .sort(),
      ["e2e/b.spec.ts", "scripts/c.mjs", "src/a.ts", "vite.config.ts"],
    );
  });
});

test("collects findings from every scope and the inline scan", async () => {
  await inTempRepo(async (dir) => {
    write(dir, "src/a.ts", "// @ts-ignore\n");
    write(dir, "scripts/b.mjs", "export {};\n");
    fakeOxlint(dir, { exit: 1, stdout: JSON.stringify(oxlintOutput) });
    const scopes = SCOPES.filter((scope) => ["node", "javascript"].includes(scope.name));
    const rules = (await collectDiagnostics(dir, scopes))
      .map((item) => item.rule)
      .toSorted((left, right) => left.localeCompare(right));
    assert.deepEqual(rules, [
      "eslint(max-params)",
      "eslint(max-params)",
      "hub-ratchet(@ts-ignore)",
      "oxlint(unknown)",
      "oxlint(unknown)",
      "typescript(no-unsafe-call)",
    ]);
  });
});

test("an oxlint crash is an error, not an empty result", async () => {
  await inTempRepo(async (dir) => {
    write(dir, "src/a.ts", "export {};\n");
    fakeOxlint(dir, { exit: 2, stdout: "", stderr: "bad config" });
    await assert.rejects(
      collectDiagnostics(dir, [SCOPES[0]]),
      /oxlint failed in the node scope \(exit 2\)\nbad config/u,
    );
  });
});

function runOxlint(args) {
  const result = spawnSync("node_modules/.bin/oxlint", ["-c", RATCHET_CONFIG, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return `${result.stdout}${result.stderr}`;
}

test("keeps the base billing boundary and its composition root exemption", () => {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-billing-"));
  const probe = join(dir, "probe.ts");
  writeFileSync(probe, 'import { x } from "./billing/index.js";\nexport const y = x;\n');
  try {
    const outside = runOxlint([probe]);
    assert.match(outside, /on 1 file/u);
    assert.match(outside, /no-restricted-imports/u);
    const roots = runOxlint([
      "--tsconfig",
      "tsconfig.json",
      "src/index.ts",
      "src/application-runtime.ts",
      "src/server/runtime.ts",
    ]);
    assert.match(roots, /on 3 files/u);
    assert.doesNotMatch(roots, /no-restricted-imports/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the length rules are off for every kind of test file", () => {
  const config = JSON.parse(readFileSync(join(repoRoot, RATCHET_CONFIG), "utf8"));
  const testFiles = config.overrides.find((item) => item.files.includes("**/*.test.ts"));
  for (const pattern of [
    "**/*.node-test.mjs",
    "e2e/**/*.spec.ts",
    "src/e2e/**",
    "**/*.contract.ts",
  ]) {
    assert.ok(testFiles.files.includes(pattern), pattern);
  }
  assert.equal(testFiles.rules["max-lines"], "off");
  assert.equal(testFiles.rules["max-lines-per-function"], "off");
  assert.equal(testFiles.rules["typescript/no-non-null-assertion"], "error");
});
