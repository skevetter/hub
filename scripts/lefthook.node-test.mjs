import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse, stringify } from "yaml";

const jobs = parse(readFileSync("lefthook.yml", "utf8"))["pre-commit"].jobs;

function jobNamed(name) {
  return jobs.find((job) => job.name === name);
}

function jobRuns(name, file) {
  const dir = mkdtempSync(join(tmpdir(), "lefthook-job-"));
  const config = join(dir, "lefthook.yml");
  const probe = { ...jobNamed(name), run: "echo MATCHED" };
  writeFileSync(config, stringify({ "pre-commit": { jobs: [probe] } }));
  try {
    const result = spawnSync(
      "node_modules/.bin/lefthook",
      ["run", "pre-commit", "--job", name, "--file", file, "--no-auto-install", "--no-tty"],
      { encoding: "utf8", env: { ...process.env, LEFTHOOK_CONFIG: config } },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.includes("MATCHED");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("pre-commit has no whole-tree lint job: the staged ratchet covers the rules", () => {
  assert.deepEqual(
    jobs.map((job) => job.name),
    ["format", "lint-ratchet", "typecheck"],
  );
  assert.match(jobNamed("lint-ratchet").run, /--files \{staged_files\}/u);
});

test("the staged ratchet runs for every file type its scopes lint", () => {
  for (const file of [
    "src/index.ts",
    "src/router.tsx",
    "vite.config.ts",
    "drizzle.config.ts",
    "e2e/helpers/hub.ts",
    "scripts/lint-ratchet.mjs",
    "src/widget.jsx",
    "src/worker.mts",
    "src/worker.cts",
  ])
    assert.equal(jobRuns("lint-ratchet", file), true, file);
});

test("the typecheck runs when TypeScript changes and not for other files", () => {
  for (const file of [
    "src/index.ts",
    "src/router.tsx",
    "e2e/helpers/hub.ts",
    "vite.config.ts",
    "tsconfig.start.json",
    "package.json",
    "package-lock.json",
  ])
    assert.equal(jobRuns("typecheck", file), true, file);
  for (const file of ["README.md", "docs/design.md", "scripts/lint-ratchet.mjs", ".github/ci.yml"])
    assert.equal(jobRuns("typecheck", file), false, file);
});
