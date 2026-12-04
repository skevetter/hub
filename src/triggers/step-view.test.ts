import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { triggerStepsView } from "./step-view.js";

const HEAD = `name: review
on:
  manual.run: {}
`;

describe("triggerStepsView", () => {
  it("lists the steps of a multi-step document in order with the shared host", () => {
    const view = triggerStepsView(
      `${HEAD}target: { daemon: build-box, cwd: /work }
steps:
  - id: plan
    agent: { provider: codex, model: gpt-5 }
    prompt: Plan the change
  - id: build
    if: steps.plan.outputs.ready
    agent: { provider: claude }
    prompt: Build it
  - id: check
    script: npm test
`,
      { detail: true },
    );
    assert.deepEqual(view, {
      status: "ready",
      daemon: "build-box",
      cwd: "/work",
      steps: [
        {
          id: "plan",
          kind: "agent",
          condition: null,
          agent: "codex/gpt-5",
          text: "Plan the change",
        },
        {
          id: "build",
          kind: "agent",
          condition: "steps.plan.outputs.ready",
          agent: "claude",
          text: "Build it",
        },
        {
          id: "check",
          kind: "script",
          condition: null,
          agent: null,
          text: "npm test",
        },
      ],
    });
  });

  it("shows the one step of a run document with the id the runs use", () => {
    const view = triggerStepsView(
      `${HEAD}run:
  target: { daemon: build-box, cwd: /work }
  agent: { provider: codex }
  prompt: Handle it
`,
      { detail: true },
    );
    assert.deepEqual(view, {
      status: "ready",
      daemon: "build-box",
      cwd: "/work",
      steps: [
        {
          id: "run",
          kind: "agent",
          condition: null,
          agent: "codex",
          text: "Handle it",
        },
      ],
    });
  });

  it("does not choose an agent that is selected when the run starts", () => {
    const view = triggerStepsView(
      `${HEAD}run:
  target: { daemon: build-box, cwd: /work }
  agent:
    select: inputs.agent
    choices:
      fast: { provider: codex }
  prompt: Handle it
`,
      { detail: true },
    );
    assert.equal(
      view.status === "ready" ? view.steps[0]?.agent : null,
      "Chosen when the run starts",
    );
  });

  it.each(["", "not: [a trigger", "name: x\nlegacy_multistep: {}\n"])(
    "has no steps for a document that does not parse (%j)",
    (yaml) => {
      assert.deepEqual(triggerStepsView(yaml, { detail: true }), { status: "unavailable" });
    },
  );
});

describe("triggerStepsView without detail", () => {
  it("keeps the ids, kinds and agents and drops prompts, scripts and conditions", () => {
    const view = triggerStepsView(
      `${HEAD}target: { daemon: build-box, cwd: /work }
steps:
  - id: plan
    agent: { provider: codex, model: gpt-5 }
    prompt: Plan with SECRET-PROMPT
  - id: check
    if: "\${{ paseo.prompt != 'SECRET-CONDITION' }}"
    script: echo SECRET-SCRIPT
`,
      { detail: false },
    );
    assert.deepEqual(view, {
      status: "ready",
      daemon: "build-box",
      cwd: "/work",
      steps: [
        { id: "plan", kind: "agent", condition: null, agent: "codex/gpt-5", text: null },
        { id: "check", kind: "script", condition: null, agent: null, text: null },
      ],
    });
    assert.doesNotMatch(JSON.stringify(view), /SECRET/u);
  });
});
