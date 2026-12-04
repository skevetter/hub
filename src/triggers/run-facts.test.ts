import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { migrateLegacyBundle } from "./configuration/index.js";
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

describe("trigger run facts", () => {
  it.each([
    [
      "manual.run",
      "filters: { from_users: [] }\n",
      [agentStep("a"), agentStep("b")],
      [true, true, false],
    ],
    ["manual.run", "", [agentStep("a"), agentStep("b")], [true, true, false]],
    [
      "manual.run",
      "filters: { from_users: [alice] }\n",
      [agentStep("a"), scriptStep],
      [true, false, true],
    ],
    [
      "github.push",
      "filters: { from_users: [octocat] }\n",
      [agentStep("a"), agentStep("b")],
      [false, false, false],
    ],
  ] as const)(
    "reads a migrated multi-step wrapper for %s",
    (event, filters, steps, [manual, noCallers, runsScript]) => {
      const yaml = legacyYaml(event, filters, steps.join(""));
      assert.match(yaml, /^legacy_multistep:/mu);
      assert.deepEqual(triggerRunFacts("legacy_multistep", yaml), {
        manual,
        noCallers,
        runsScript,
      });
    },
  );

  it("treats an unreadable legacy document as having no run facts", () => {
    assert.deepEqual(triggerRunFacts("legacy_multistep", "invalid: ["), {
      manual: false,
      noCallers: false,
      runsScript: false,
    });
  });

  it("finds an empty manual audience in a document with several events", () => {
    const yaml = `name: multi
on:
  github.push: {}
  manual.run:
    filters: { from_users: [] }
run:
  target: { daemon: devbox, cwd: /workspace }
  agent: { provider: codex }
  prompt: Go
`;
    assert.deepEqual(triggerRunFacts("single_run", yaml), {
      manual: true,
      noCallers: true,
      runsScript: false,
    });
  });

  it("reads a manual event that is built with a YAML merge key", () => {
    const yaml = `name: merged
on:
  manual.run:
    <<: {}
run:
  target: { daemon: devbox, cwd: /workspace }
  agent: { provider: codex }
  prompt: Go
`;
    assert.deepEqual(triggerRunFacts("single_run", yaml), {
      manual: true,
      noCallers: false,
      runsScript: false,
    });
  });

  it("does not flag a manual event that allows callers", () => {
    const yaml = `name: one
on:
  manual.run: {}
run:
  target: { daemon: devbox, cwd: /workspace }
  script: echo ok
`;
    assert.deepEqual(triggerRunFacts("single_run", yaml), {
      manual: true,
      noCallers: false,
      runsScript: true,
    });
  });
});
