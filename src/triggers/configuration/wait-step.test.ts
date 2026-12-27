import { describe, expect, test } from "vitest";
import {
  changeStepAction,
  createTriggerYaml,
  projectTriggerForm,
  triggerFormErrors,
  type TriggerFormValue,
} from "./editor.js";
import { changeWaitKind } from "./editor-step-list.js";
import { compileTriggerDocument } from "./index.js";

function document(steps: string, root = ""): string {
  return `name: release
on:
  manual.run:
    filters:
      from_users: [alice]
target:
  daemon: devbox
  cwd: /workspace/webapp
${root}steps:
${steps}`;
}

const APPLY = `  - id: apply
    script: ./apply.sh
    max_runtime: 10m
`;

function compiled(steps: string) {
  const [event] = compileTriggerDocument(document(steps)).events;
  if (event === undefined) throw new Error("expected an event");
  return event;
}

function editable(yaml: string): TriggerFormValue {
  const projection = projectTriggerForm(yaml);
  if (projection.status !== "editable") throw new Error(projection.reason);
  return projection.value;
}

describe("wait steps in a trigger document", () => {
  test("an approval gets a 24 hour limit unless it sets one", () => {
    const [waiting] = compiled(`  - id: approve
    wait:
      approval: {}
`).steps;
    expect(waiting).toMatchObject({ kind: "wait", maxRuntimeMs: 86_400_000 });
  });

  test("the run deadline includes a delay with time to finish it", () => {
    const event = compiled(`  - id: pause
    wait:
      delay: 1h
${APPLY}`);
    expect(event.maxRuntimeMs).toBe(3_600_000 + 60_000 + 600_000);
  });

  test("a later step may read the decision", () => {
    expect(() =>
      compiled(`  - id: approve
    wait:
      approval: {}
  - id: apply
    if: \${{ steps.approve.outputs.decided_by == 'alice' }}
    script: ./apply.sh
`),
    ).not.toThrow();
  });

  test.each([
    ["both kinds", "      approval: {}\n      delay: 10m\n"],
    ["neither kind", "      {}\n"],
    ["a delay over a day", "      delay: 25h\n"],
    ["a delay under a second", "      delay: 500ms\n"],
    ["a message that reads a secret", "      approval:\n        message: ${{ paseo.keys.a }}\n"],
  ])("refuses %s", (_name, wait) => {
    expect(() => compiled(`  - id: hold\n    wait:\n${wait}`)).toThrow();
  });

  test("refuses max_runtime on a delay and wait under run", () => {
    expect(() =>
      compiled(`  - id: hold
    max_runtime: 1h
    wait:
      delay: 10m
`),
    ).toThrow(/does not apply to a delay/u);
    expect(() =>
      compileTriggerDocument(
        document("", "").replace("steps:\n", "run:\n  wait:\n    delay: 10m\n"),
      ),
    ).toThrow();
  });
});

describe("wait steps in the trigger form", () => {
  test.each([
    ["an approval", "      approval:\n        message: Ship it?\n", { waitKind: "approval" }],
    ["a delay", "      delay: 10m\n", { waitKind: "delay", waitDelay: "10m" }],
  ])("reads %s and writes it back", (_name, wait, expected) => {
    const yaml = document(`  - id: hold\n    wait:\n${wait}${APPLY}`);
    const form = editable(yaml);
    expect(form.steps[0]).toMatchObject({ action: "wait", ...expected });
    expect(triggerFormErrors(form)).toEqual({});
    expect(compileTriggerDocument(createTriggerYaml(form)).events).toEqual(
      compileTriggerDocument(yaml).events,
    );
  });

  test("turns a script step into a delay", () => {
    const form = editable(document(APPLY));
    const changed = changeStepAction(form, 0, "wait");
    for (const step of changed.steps) step.waitKind = "delay";
    const yaml = createTriggerYaml(changed);
    expect(yaml).toContain("delay: 10m");
    expect(yaml).not.toContain("max_runtime");
  });
});

describe("a wait for CI in a trigger", () => {
  const CHECKS = `  - id: ci
    wait:
      github_checks:
        connection: github
        repo: acme/app
        ref: main
`;

  test("gets a one hour limit and reads every thirty seconds", () => {
    const [waiting] = compiled(CHECKS).steps;
    expect(waiting).toMatchObject({
      maxRuntimeMs: 3_600_000,
      wait: { type: "github_checks", connection: "github", pollMs: 30_000 },
    });
  });

  test("a later step may read the result", () => {
    expect(() =>
      compiled(`${CHECKS}  - id: fix
    if: \${{ steps.ci.outputs.conclusion == 'failure' }}
    script: ./fix.sh
`),
    ).not.toThrow();
  });

  test.each([
    ["a second kind", "        ref: main\n      delay: 10m\n"],
    ["a poll under 15s", "        ref: main\n        poll: 5s\n"],
    ["a poll over 5m", "        ref: main\n        poll: 6m\n"],
    ["no ref", ""],
    ["a ref that reads a secret", "        ref: ${{ paseo.keys.a }}\n"],
    ["more than 20 workflows", `        ref: main\n        workflows: [${"a,".repeat(21)}]\n`],
  ])("refuses %s", (_name, rest) => {
    expect(() => compiled(CHECKS.replace("        ref: main\n", rest))).toThrow();
  });

  test("refuses a repository that is not owner/name", () => {
    expect(() => compiled(CHECKS.replace("acme/app", "acme"))).toThrow(/owner\/name/u);
  });

  test("is read by the form and written back", () => {
    const yaml = document(`${CHECKS}        workflows: [CI, Lint]
        poll: 1m
    max_runtime: 45m
${APPLY}`);
    const form = editable(yaml);
    expect(form.steps[0]).toMatchObject({
      waitKind: "github_checks",
      waitWorkflows: "CI, Lint",
      maxRuntime: "45m",
    });
    expect(triggerFormErrors(form)).toEqual({});
    expect(compileTriggerDocument(createTriggerYaml(form)).events).toEqual(
      compileTriggerDocument(yaml).events,
    );
  });

  test("moves an untouched limit with the kind of wait, and asks for what CI needs", () => {
    const approval = changeStepAction(editable(document(APPLY)), 0, "wait");
    const checks = changeWaitKind(approval, 0, "github_checks");
    expect(checks.steps[0]?.maxRuntime).toBe("1h");
    expect(changeWaitKind(checks, 0, "approval").steps[0]?.maxRuntime).toBe("24h");
    expect(Object.keys(triggerFormErrors(checks))).toHaveLength(3);
  });
});
