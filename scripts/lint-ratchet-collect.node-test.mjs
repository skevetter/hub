import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

function oxlintCalls(dir) {
  const log = join(dir, "calls.txt");
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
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
    `#!/bin/sh\necho "$@" >> "${dir}/calls.txt"\ncat "${dir}/out.json"\ncat "${dir}/err.txt" >&2\nexit ${exit}\n`,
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

test("named files go only to the scopes that own them", async () => {
  await inTempRepo(async (dir) => {
    for (const file of [
      "src/a.ts",
      "src/b.tsx",
      "vite.config.ts",
      "e2e/c.spec.ts",
      "scripts/d.mjs",
    ]) {
      write(dir, file, "export {};\n");
    }
    fakeOxlint(dir, { exit: 0, stdout: JSON.stringify({ diagnostics: [] }) });
    const files = ["src/a.ts", "src/b.tsx", "vite.config.ts", "e2e/c.spec.ts", "scripts/d.mjs"];
    await collectDiagnostics(dir, SCOPES, files);
    const calls = oxlintCalls(dir).map((line) => line.split(" -f json ")[1]);
    assert.deepEqual(calls.toSorted(), [
      "e2e/c.spec.ts",
      "scripts/d.mjs",
      "src/a.ts",
      "src/a.ts src/b.tsx vite.config.ts",
    ]);
  });
});

test("module augmentations join the named files so route types resolve", async () => {
  await inTempRepo(async (dir) => {
    write(dir, "src/a.ts", "export {};\n");
    write(dir, "src/b.tsx", "export {};\n");
    write(dir, "src/aug.ts", 'declare module "x" {}\n');
    write(dir, "src/router.tsx", 'declare module "@tanstack/react-router" {}\n');
    write(dir, "src/routeTree.gen.ts", "declare module 'x' {}\n");
    write(dir, "src/plain.ts", "export {};\n");
    fakeOxlint(dir, { exit: 0, stdout: JSON.stringify({ diagnostics: [] }) });
    await collectDiagnostics(dir, SCOPES, ["src/a.ts"]);
    const calls = oxlintCalls(dir).map((line) => line.split(" -f json ")[1]);
    assert.deepEqual(calls.toSorted(), [
      "src/a.ts src/aug.ts",
      "src/a.ts src/aug.ts src/router.tsx",
    ]);
    await collectDiagnostics(dir, SCOPES, ["src/b.tsx"]);
    const tsxCall = oxlintCalls(dir)
      .slice(2)
      .map((line) => line.split(" -f json ")[1]);
    assert.deepEqual(tsxCall, ["src/b.tsx src/aug.ts src/router.tsx"]);
  });
});

test("each scope owns the file kinds its whole-tree run lints", () => {
  const owner = (file) => SCOPES.filter((scope) => scope.owns(file)).map((scope) => scope.name);
  assert.deepEqual(owner("src/a.ts"), ["node", "start"]);
  assert.deepEqual(owner("src/a.mts"), ["node", "start"]);
  assert.deepEqual(owner("src/b.tsx"), ["start"]);
  assert.deepEqual(owner("src/c.jsx"), ["node", "start"]);
  assert.deepEqual(owner("drizzle.config.ts"), ["start"]);
  assert.deepEqual(owner("playwright.config.ts"), ["e2e"]);
  assert.deepEqual(owner("scripts/d.mjs"), ["javascript"]);
  assert.deepEqual(owner("bin/tools/e.js"), ["javascript"]);
  assert.deepEqual(owner("docs/x.ts"), []);
});

test("a scope with no named file does not run, and a deleted file is not linted", async () => {
  await inTempRepo(async (dir) => {
    write(dir, "src/a.ts", "export {};\n");
    fakeOxlint(dir, { exit: 0, stdout: JSON.stringify({ diagnostics: [] }) });
    await collectDiagnostics(dir, SCOPES, ["src/a.ts", "src/gone.ts", "README.md"]);
    assert.equal(oxlintCalls(dir).length, 2);
    await collectDiagnostics(dir, SCOPES, []);
    assert.equal(oxlintCalls(dir).length, 2);
  });
});

test("the inline scan reads only the named files", async () => {
  await inTempRepo((dir) => {
    write(dir, "src/a.ts", "// @ts-ignore\n");
    write(dir, "src/b.ts", "// @ts-ignore\n");
    assert.deepEqual(
      inlineDisableFindings(dir, ["src/b.ts"]).map((item) => item.file),
      ["src/b.ts"],
    );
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
  const ratchet = JSON.parse(readFileSync(join(repoRoot, RATCHET_CONFIG), "utf8"));
  const base = JSON.parse(readFileSync(join(repoRoot, "oxlint.json"), "utf8"));
  const fileLength = ratchet.overrides.find((item) => item.rules["max-lines"] === "off");
  const functionLength = base.overrides.find(
    (item) => item.rules["max-lines-per-function"] === "off",
  );
  assert.deepEqual(ratchet.extends, ["./oxlint.json"]);
  assert.ok(fileLength);
  assert.ok(functionLength);
  for (const pattern of [
    "**/*.test.ts",
    "**/*.test.tsx",
    "**/*.contract.ts",
    "**/*.node-test.mjs",
    "e2e/**/*.spec.ts",
    "src/e2e/**",
    "src/test-utils/**",
  ]) {
    assert.ok(functionLength.files.includes(pattern), pattern);
  }
  assert.deepEqual(fileLength.files, functionLength.files);
  assert.equal(fileLength.rules["max-lines-per-function"], undefined);
  assert.equal(ratchet.rules["typescript/no-non-null-assertion"], "error");
  assert.equal(fileLength.rules["typescript/no-non-null-assertion"], undefined);
});
