import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { unexpectedTestFiles } from "./check-package-contents.mjs";

const readJson = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

test("flags test files, helpers, fixtures and harness output", () => {
  const leaked = [
    "dist/db/pg.test.js",
    "dist/db/pg.integration.test.js",
    "dist/db/agent.spec.js",
    "dist/__tests__/x.js",
    "dist/a/__snapshots__/x.js",
    "dist/db/test-utils/runtime.js",
    "dist/run-stream/test-utils.js",
    "dist/agent-sessions/credential-test-fixtures.js",
    "dist/triggers/schedule/test-fixture.js",
    "dist/triggers/test-fixtures/a.js",
    "dist/triggers/schedule/test-daemon.js",
    "dist/e2e/harness/index.js",
    "dist/e2e/hub-foundation.e2e.test.js",
    "dist/e2e/other.js",
  ];
  assert.deepEqual(unexpectedTestFiles(leaked), [...leaked].sort());
});

test("allows the browser child closure", () => {
  const allowed = [
    "dist/e2e/harness/browser-account-emails.js",
    "dist/e2e/harness/browser-account-setup.js",
    "dist/e2e/harness/browser-billing.js",
    "dist/e2e/harness/browser-child.js",
    "dist/e2e/harness/browser-provider-applications.js",
    "dist/e2e/harness/browser-providers.js",
    "dist/test-utils/slack-socket-fixture.js",
  ];
  assert.deepEqual(unexpectedTestFiles(allowed), []);
});

test("keeps lookalike runtime files", () => {
  const runtime = [
    "dist/index.js",
    "dist/latest.js",
    "dist/contest.js",
    "dist/attest-fixture.js",
    "dist/protest-utils.js",
    "dist/testing-notes.js",
    "dist/triggers/schedule/test-daemon-status.js",
    "dist/routes/test/smoke.js",
    "dist/e2e-names.js",
    "dist/db/specifics.js",
  ];
  assert.deepEqual(unexpectedTestFiles(runtime), []);
});

test("ignores paths outside dist", () => {
  const outside = [
    "package.json",
    "bin/paseo-hub.js",
    ".output/server/x.test.js",
    "drizzle/meta/_journal.json",
  ];
  assert.deepEqual(unexpectedTestFiles(outside), []);
});

test("the build config keeps one harness entry and the package builds from it", () => {
  const build = readJson("../tsconfig.build.json");
  assert.deepEqual(build.files, ["src/e2e/harness/browser-child.ts"]);
  assert.ok(build.exclude.includes("src/e2e/**"));
  const { scripts } = readJson("../package.json");
  assert.equal(scripts["build:node"], "tsgo -p tsconfig.build.json");
  assert.equal(scripts["typecheck:node"], "tsgo --noEmit -p tsconfig.json");
});
