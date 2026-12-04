import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { compileTriggerDocument, migrateLegacyBundle } from "./configuration/index.js";
import { triggerRunFacts } from "./run-facts.js";

const hub = `
environments:
  runner: { kind: daemon, daemon: devbox, cwd: /workspace }
agents:
  codex: { provider: codex, model: gpt-5.6-sol }
`;

const agentStep = (id: string) => `  - id: ${id}
    environment: runner
    max_runtime: 1h
    idle_timeout: 10m
    agent: codex
    prompt: [{ text: work }]
`;

const scriptStep = `  - id: build
    environment: runner
    max_runtime: 1h
    script: echo ok
`;

function legacyYaml(event: string, filters: string, steps: string): string {
  const [trigger] = migrateLegacyBundle({
    files: [
      { path: ".paseo/hub.yml", content: hub },
      {
        path: ".paseo/workflows/flow.yml",
        content: `name: flow\non: ${event}\nmax_runtime: 2h\n${filters}steps:\n${steps}`,
      },
    ],
  });
  assert.equal(trigger?.format, "legacy_multistep");
  return trigger?.yaml ?? "";
}

const NONE = { manual: false, manualOnly: false, noCallers: false, runsScript: false };

function singleRun(on: string, run: string): string {
  return `name: doc
on:
${on}
run:
  target: { daemon: devbox, cwd: /workspace }
${run}
`;
}

const AGENT_RUN = "  agent: { provider: codex, mode: full-access }\n  prompt: Go";
const SCHEDULE =
  '  schedule.tick:\n    recurrence: { start: "2026-01-01T09:00:00", rule: "FREQ=DAILY", timezone: UTC }';

/** The facts of a document the save path accepts. */
function singleRunFacts(yaml: string) {
  compileTriggerDocument(yaml);
  return triggerRunFacts("single_run", yaml);
}

describe("trigger run facts", () => {
  it.each([
    [
      "manual.run",
      "filters: { from_users: [] }\n",
      [agentStep("a"), agentStep("b")],
      { manual: true, manualOnly: true, noCallers: true, runsScript: false },
    ],
    [
      "manual.run",
      "",
      [agentStep("a"), agentStep("b")],
      { manual: true, manualOnly: true, noCallers: true, runsScript: false },
    ],
    [
      "manual.run",
      "filters: { from_users: [alice] }\n",
      [agentStep("a"), scriptStep],
      { manual: true, manualOnly: true, noCallers: false, runsScript: true },
    ],
    ["github.push", "filters: { from_users: [octocat] }\n", [agentStep("a"), agentStep("b")], NONE],
  ] as const)("reads a migrated multi-step wrapper for %s", (event, filters, steps, expected) => {
    const yaml = legacyYaml(event, filters, steps.join(""));
    assert.match(yaml, /^legacy_multistep:/mu);
    assert.deepEqual(triggerRunFacts("legacy_multistep", yaml), expected);
  });

  it("treats an unreadable legacy document as having no run facts", () => {
    assert.deepEqual(triggerRunFacts("legacy_multistep", "invalid: ["), NONE);
  });

  it("finds an empty manual audience beside another event, which is not manual only", () => {
    const yaml = singleRun(
      `${SCHEDULE}\n  manual.run:\n    filters: { from_users: [] }`,
      AGENT_RUN,
    );
    assert.deepEqual(singleRunFacts(yaml), {
      manual: true,
      manualOnly: false,
      noCallers: true,
      runsScript: false,
    });
  });

  it("reads a manual event that is built with a YAML merge key", () => {
    const yaml = singleRun("  manual.run:\n    <<: {}", AGENT_RUN);
    assert.deepEqual(singleRunFacts(yaml), {
      manual: true,
      manualOnly: true,
      noCallers: false,
      runsScript: false,
    });
  });

  it("does not flag a manual script trigger that names its callers", () => {
    const yaml = singleRun(
      "  manual.run:\n    filters: { from_users: [alice] }",
      "  script: echo ok",
    );
    assert.deepEqual(singleRunFacts(yaml), {
      manual: true,
      manualOnly: true,
      noCallers: false,
      runsScript: true,
    });
  });
});
