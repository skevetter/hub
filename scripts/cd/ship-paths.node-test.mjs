import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";
import { shouldShip } from "./ship-paths.mjs";

const tag = "v1.0.0";
const unreadable = () => {
  throw new Error("manifest unavailable");
};
const root = new URL("../../", import.meta.url);
const buildInputs = [
  "package.json",
  "package-lock.json",
  ".npmrc",
  "Dockerfile",
  "vite.config.ts",
  "drizzle.config.ts",
  "tsconfig.json",
  "tsconfig.start.json",
];

test("ships the initial release and mixed changes with a runtime path", () => {
  assert.equal(shouldShip("", []), true);
  assert.equal(shouldShip(tag, []), false);
  assert.equal(shouldShip(tag, ["README.md", "src/app.ts"]), true);
});

test("ships build inputs, runtime paths, and unknown paths", () => {
  for (const path of [
    ...buildInputs,
    "bin/paseo-hub.js",
    "drizzle/0050_example.sql",
    "src/e2e/harness/hub-child.ts",
    "src/e2e/harness/index.tsx",
    "src/e2e/harness/index.js",
    "x/src/e2e/harness/index.ts",
    "src/run-stream/index.ts",
    "src/run-stream/test-utils.tsx",
    "src/run-stream/test-utils.js",
    "src/session/test-utils.ts",
    "x/src/run-stream/test-utils.ts",
    ".gitignore",
    ".dockerignore",
    "new-config.toml",
    "new-directory/task.mjs",
    "src/lint-baseline.json",
    "lint-baseline.json.bak",
    "src/.nvmrc",
    "anything/renovate.json",
    ".nvmrc.bak",
    ".nvmrcx",
    "renovate.json5",
    "src/oxlint.ratchet.json",
    "oxlint.ratchet.json.bak",
    "oxlint.ratchetx.json",
    "oxlint.other.json",
  ]) {
    assert.equal(shouldShip(tag, [path], unreadable), true, path);
  }
});

test("ships a rename into or out of a runtime path and fails closed on dot segments", () => {
  // Git reports both names because diffPaths disables rename detection.
  const rename = ["scripts/example.mjs", "bin/example.mjs"];
  for (const paths of [rename, rename.toReversed()]) {
    assert.equal(shouldShip(tag, paths), true);
  }
  for (const path of [
    "./scripts/test-shard.mjs",
    "scripts/cd/../../src/x.ts",
    "scripts/./tool.mjs",
  ]) {
    assert.equal(shouldShip(tag, [path]), true, path);
  }
});

test("does not ship docs, tests, tooling, or deploy examples alone", () => {
  for (const path of [
    "README.md",
    "LICENSE",
    "docs/asset.svg",
    "examples/demo.yml",
    "scripts/start.mjs",
    ".github/workflows/main.yml",
    "e2e/workflow.spec.ts",
    "src/foo.test.ts",
    "src/foo.spec.ts",
    "src/e2e/hub.e2e.test.ts",
    "src/__tests__/x.ts",
    "src/__snapshots__/x.sha256",
    "src/test-fixtures/payload.json",
    "src/test-utils/example.ts",
    "src/run-stream/test-utils.ts",
    "src/e2e/harness/index.ts",
    "src/linear-pilot/test-fixtures.ts",
    "src/config/fixtures/current-project/.paseo/hub.yml",
    "src/triggers/fixtures/manual-smoke.json",
    "src/receipt-retention/README.md",
    "lefthook.yml",
    ".nvmrc",
    "renovate.json",
    ".oxfmtrc.json",
    "oxlint.strict.json",
    "oxlint.ratchet.json",
    "playwright.config.ts",
    "vitest.config.ts",
    "tsconfig.e2e.json",
    "components.json",
    "paseo.json",
    "lint-baseline.json",
    "compose.yml",
    "fly.toml",
    "fly.example.toml",
    "hub.yml.example",
    ".env.example",
    "slack-app-manifest.yml",
    "slack-webhook-app-manifest.yml",
  ]) {
    assert.equal(shouldShip(tag, [path]), false, path);
  }
});

test("does not ship the recent test, workflow, and changed-paths change sets", () => {
  for (const paths of [
    ["docs/testing.md", "scripts/test-shard.mjs", "scripts/test-shard.node-test.mjs"],
    [".github/workflows/main.yml"],
    ["scripts/cd/changed-paths.mjs", "scripts/cd/changed-paths.node-test.mjs"],
    ["vitest.config.ts", "src/db/runtime/internal/postgres-shutdown.test.ts"],
    [".nvmrc", "renovate.json", ".github/workflows/ci.yml"],
    ["oxlint.ratchet.json", "scripts/lint-ratchet.mjs", "scripts/lint-ratchet/collect.mjs"],
  ]) {
    assert.equal(shouldShip(tag, paths), false, paths.join(", "));
  }
});

test("ships when a version file or bot config changes together with a package input", () => {
  assert.equal(shouldShip(tag, [".nvmrc", "package.json"], unreadable), true);
  assert.equal(shouldShip(tag, ["renovate.json", "Dockerfile"]), true);
});

const baseManifest = {
  name: "@getpaseo/hub",
  version: "1.0.0",
  type: "module",
  bin: { "paseo-hub": "bin/paseo-hub.js" },
  files: ["bin", "dist", ".output", "drizzle"],
  engines: { node: ">=22" },
  dependencies: { zod: "^4.0.0" },
  devDependencies: { vitest: "^4.0.0" },
  scripts: {
    build: "npm run build:node && npm run build:start",
    "build:node": "node node_modules/typescript-native/bin/tsc -p tsconfig.build.json",
    "build:start": "vite build",
    prepack: "npm run build",
    start: "node dist/index.js",
    test: "vitest run",
    "test:scripts": "node --test scripts/cd/*.node-test.mjs",
    lint: "oxlint",
  },
};

function manifestShips(change) {
  const after = structuredClone(baseManifest);
  change(after);
  const read = (ref) => (ref === "HEAD" ? after : structuredClone(baseManifest));
  return shouldShip(tag, ["package.json"], read);
}

test("does not ship a package.json change that only adds or edits dev scripts", () => {
  for (const change of [
    (m) => (m.scripts["test:public-api:built"] = "vitest run src/public-api"),
    (m) => (m.scripts["test:scripts"] = "node --test scripts/**/*.node-test.mjs"),
    (m) => (m.scripts.lint = "oxlint --deny-warnings"),
    (m) => (m.scripts["format:check"] = "oxfmt --check"),
    (m) => delete m.scripts.test,
    (m) => (m.scripts = Object.fromEntries(Object.entries(m.scripts).toReversed())),
    () => {},
  ]) {
    assert.equal(manifestShips(change), false, change.toString());
  }
});

test("ships a package.json change to anything the build, package, or runtime reads", () => {
  for (const change of [
    (m) => (m.version = "1.0.1"),
    (m) => (m.dependencies.zod = "^4.1.0"),
    (m) => (m.devDependencies.vitest = "^4.1.0"),
    (m) => (m.engines.node = ">=26"),
    (m) => (m.files = ["bin", "dist"]),
    (m) => (m.bin = {}),
    (m) => (m.type = "commonjs"),
    (m) => (m.overrides = { semver: "7.7.2" }),
    (m) => (m.scripts.build = "vite build"),
    (m) => (m.scripts["build:node"] = "tsc"),
    (m) => (m.scripts.prepack = "npm run build && npm run lint"),
    (m) => (m.scripts.start = "node dist/server.js"),
    (m) => (m.scripts.postinstall = "node setup.js"),
    (m) => (m.scripts.install = "node-gyp rebuild"),
    (m) => (m.scripts.prepare = "node setup.js"),
    (m) => (m.scripts.dev = "vite dev"),
  ]) {
    assert.equal(manifestShips(change), true, change.toString());
  }
});

test("ships when a build script runs a dev script, directly or through another one", () => {
  const before = structuredClone(baseManifest);
  before.scripts.prepack = "npm run build && npm run test";
  before.scripts.test = "npm run test:scripts && vitest run";
  const edits = [
    (m) => (m.scripts.test = "npm run test:scripts && vitest run --bail"),
    (m) => (m.scripts["test:scripts"] = "node --test scripts/other.node-test.mjs"),
  ];
  for (const edit of edits) {
    const after = structuredClone(before);
    edit(after);
    const read = (ref) => (ref === "HEAD" ? after : before);
    assert.equal(shouldShip(tag, ["package.json"], read), true, edit.toString());
  }
  const unchanged = (ref) => (ref === "HEAD" ? structuredClone(before) : before);
  assert.equal(shouldShip(tag, ["package.json"], unchanged), false);
});

test("does not ship a new script in any dev script family", () => {
  for (const name of [
    "test:watch",
    "lint:fix",
    "format",
    "format:files",
    "typecheck",
    "typecheck:e2e",
    "check",
    "check:types",
    "e2e",
    "e2e:ui",
  ]) {
    assert.equal(
      manifestShips((m) => (m.scripts[name] = "node tool.mjs")),
      false,
      name,
    );
  }
});

test("ships a new npm hook for any script, including hooks of dev scripts", () => {
  for (const name of [
    "prebuild",
    "postbuild",
    "pretest",
    "posttest",
    "pretest:build",
    "posttest:build",
    "prelint",
    "preformat",
    "pretypecheck",
    "precheck",
    "pree2e",
    "preprepare",
  ]) {
    assert.equal(
      manifestShips((m) => (m.scripts[name] = "node tool.mjs")),
      true,
      name,
    );
  }
});

test("ships a change in the order of conditional exports and imports", () => {
  const swap = (conditions) => ({ default: conditions.default, node: conditions.node });
  const withConditions = (m) => {
    m.exports = { ".": { node: "./node.mjs", default: "./default.mjs" } };
    m.imports = { "#db": { node: "./node-db.mjs", default: "./default-db.mjs" } };
  };
  for (const reorder of [
    (m) => (m.exports["."] = swap(m.exports["."])),
    (m) => (m.imports["#db"] = swap(m.imports["#db"])),
  ]) {
    const before = structuredClone(baseManifest);
    withConditions(before);
    const after = structuredClone(before);
    reorder(after);
    const read = (ref) => (ref === "HEAD" ? after : before);
    assert.equal(shouldShip(tag, ["package.json"], read), true, reorder.toString());
    const sameOrder = structuredClone(before);
    sameOrder.scripts["test:new"] = "vitest run";
    assert.equal(
      shouldShip(tag, ["package.json"], (ref) => (ref === "HEAD" ? sameOrder : before)),
      false,
    );
  }
});

test("ships when a retained script reaches dev scripts through a glob, variable or runner", () => {
  for (const body of [
    "run-s test:*",
    "npm run 'te*'",
    "npm run $SCRIPT",
    "npm run `echo test`",
    "echo test:scripts | xargs npm run",
    "npm-run-all lint",
    "npm run te''st",
    'npm run "test"',
    "sh -c 'npm run test'",
    "bash -c npm_run_test",
    "eval npm run test",
    "npm t",
    "npm tst",
    "npm test",
    "npm run test\\:scripts",
  ]) {
    const before = structuredClone(baseManifest);
    before.scripts.prepack = body;
    const after = structuredClone(before);
    after.scripts["test:scripts"] = "node --test scripts/other.node-test.mjs";
    const read = (ref) => (ref === "HEAD" ? after : before);
    assert.equal(shouldShip(tag, ["package.json"], read), true, body);
  }
  const before = structuredClone(baseManifest);
  before.scripts.prepack = "npm run check";
  before.scripts.check = "run-s test:*";
  const after = structuredClone(before);
  after.scripts["test:scripts"] = "node --test scripts/other.node-test.mjs";
  assert.equal(
    shouldShip(tag, ["package.json"], (ref) => (ref === "HEAD" ? after : before)),
    true,
  );
});

test("ships package.json when a manifest cannot be read or is invalid", () => {
  assert.equal(shouldShip(tag, ["package.json"], unreadable), true);
  assert.equal(
    shouldShip(tag, ["package.json"], () => null),
    true,
  );
});

test("a dev-script-only package.json change does not hide another shipping path", () => {
  const read = (ref) => {
    const manifest = structuredClone(baseManifest);
    if (ref === "HEAD") manifest.scripts["test:new"] = "vitest run";
    return manifest;
  };
  assert.equal(shouldShip(tag, ["package.json", "docs/testing.md"], read), false);
  assert.equal(shouldShip(tag, ["package.json", "src/app.ts"], read), true);
  assert.equal(shouldShip(tag, ["package.json", "package-lock.json"], read), true);
});

function command(t, name, args) {
  const result = spawnSync(name, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error?.code === "ENOENT") {
    t.skip(`${name} is unavailable`);
    return undefined;
  }
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function isRuntimeSource(path) {
  if (!path.startsWith("src/")) return true;
  return ![
    /\/(?:__tests__|__snapshots__|test-fixtures|test-utils)\//u,
    /^src\/(?:config\/fixtures\/current-project|triggers\/fixtures)\//u,
    /^src\/(?:run-stream\/test-utils|e2e\/harness\/index)\.ts$/u,
    /(?:\/|-)test-fixtures?\.[^/]+$/u,
    /\.(?:(?:node-test|test|spec)\.[^/]+|snap|mdx?)$/iu,
  ].some((pattern) => pattern.test(path));
}

test("ships every tracked runtime source and package input", (t) => {
  const tracked = command(t, "git", ["ls-files", "-z", "--", "src", "bin", "drizzle"]);
  if (tracked === undefined) return;
  const sources = tracked.split("\0").filter(Boolean).filter(isRuntimeSource);
  assert.ok(sources.length > 0);
  for (const path of [...sources, ...buildInputs]) {
    assert.equal(shouldShip(tag, [path], unreadable), true, path);
  }
});

test("ships packed runtime paths, including build outputs when present", (t) => {
  const packed = command(t, "npm", ["pack", "--dry-run", "--json", "--ignore-scripts"]);
  if (packed === undefined) return;
  const [{ files }] = JSON.parse(packed);
  const directories = ["bin", "drizzle", "dist", ".output"];
  for (const directory of directories.filter((dir) => existsSync(new URL(`${dir}/`, root)))) {
    const entries = files.filter(({ path }) => path.startsWith(`${directory}/`));
    assert.ok(entries.length > 0, `Expected npm to pack ${directory}/`);
    for (const { path } of entries) {
      assert.equal(shouldShip(tag, [path]), true, path);
    }
  }
});
