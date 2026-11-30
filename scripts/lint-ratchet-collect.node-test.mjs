import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  RATCHET_CONFIG,
  SCOPES,
  collectDiagnostics,
  directiveFindings,
  dropTypedRules,
  inlineDisableFindings,
  oxlintArgs,
  parseOxlintJson,
} from "./lint-ratchet/collect.mjs";

// Built at run time so this file holds no suppression comment of its own.
function mark(text) {
  return `// ${text}`;
}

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
      code: "typescript-eslint(no-unsafe-call)",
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
      rule: "typescript-eslint(no-unsafe-call)",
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
  assert.deepEqual(
    SCOPES.map((scope) => scope.name),
    ["node", "start", "e2e", "javascript"],
  );
  assert.equal(
    SCOPES.find((scope) => scope.name === "javascript").args.includes("--tsconfig"),
    false,
  );
});

test("counts each kind of inline suppression comment", () => {
  const source = [
    mark("oxlint-disable-next-line no-console"),
    `const a = 1; ${mark("eslint-disable-line no-var")}`,
    `/* ${"eslint-disable"} max-lines */`,
    mark("@ts-expect-error reason"),
    `//${"@ts-ignore"}`,
    mark("@ts-nocheck"),
    "const text = 'oxlint-disable is only text here';",
    "// we never use an eslint-disable comment",
  ].join("\n");
  assert.deepEqual(
    directiveFindings("src/a.ts", source).map((item) => [item.rule, item.line]),
    [
      ["hub-ratchet(oxlint-disable)", 1],
      ["hub-ratchet(eslint-disable)", 2],
      ["hub-ratchet(eslint-disable)", 3],
      ["hub-ratchet(@ts-expect-error)", 4],
      ["hub-ratchet(@ts-ignore)", 5],
      ["hub-ratchet(@ts-nocheck)", 6],
    ],
  );
});

test("scans tracked and new source files, not generated or unrelated ones", () => {
  inTempRepo((dir) => {
    write(dir, "src/a.ts", `${mark("@ts-ignore")}\n`);
    write(dir, "src/routeTree.gen.ts", `${mark("@ts-nocheck")}\n`);
    write(dir, "e2e/b.spec.ts", `${mark("eslint-disable-next-line")}\n`);
    write(dir, "scripts/c.mjs", `${mark("oxlint-disable-next-line")}\n`);
    write(dir, "docs/example.ts", `${mark("@ts-ignore")}\n`);
    write(dir, "node_modules/x/index.ts", `${mark("@ts-ignore")}\n`);
    write(dir, ".gitignore", "node_modules/\n");
    write(dir, "vite.config.ts", `${mark("@ts-ignore")}\n`);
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
    write(dir, "src/a.ts", `${mark("@ts-ignore")}\n`);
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
      "typescript-eslint(no-unsafe-call)",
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
