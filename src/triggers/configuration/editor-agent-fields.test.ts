import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import {
  patchFirstStep,
  patchTriggerYaml,
  projectTriggerForm,
  triggerFormErrors,
  type TriggerFormValue,
} from "./editor.js";

const YAML = `name: chat
enabled: true
on:
  manual.run: {}
run:
  target:
    daemon: mac
    cwd: /repo
  agent:
    provider: codex
    mode: full-access
  continuation:
    mode: conversation
  max_runtime: 2h
  idle_timeout: 10m
  tools:
    slack:
      connection: team # the team workspace
      actions: [read]
      channels: [C01]
  prompt: Summarize.
`;

function editable(yaml: string): TriggerFormValue {
  const projection = projectTriggerForm(yaml);
  if (projection.status !== "editable") throw new Error(projection.reason);
  return projection.value;
}

describe("scoped chat tools in the form", () => {
  test("reads a grant and leaves the YAML alone when nothing changes", () => {
    const form = editable(YAML);

    expect(form.steps[0]?.tools).toEqual({
      slack: { connection: "team", channels: "C01", actions: ["read"] },
    });
    expect(patchTriggerYaml(YAML, form)).toBe(YAML);
  });

  test("edits one grant, adds another, and keeps comments", () => {
    const form = editable(YAML);
    const patched = patchTriggerYaml(
      YAML,
      patchFirstStep(form, {
        tools: {
          slack: { connection: "team", channels: "C01, C02", actions: ["read", "post"] },
          discord: { connection: "guild", channels: "123", actions: ["post"] },
        },
      }),
    );

    expect(patched).toContain("# the team workspace");
    expect(parse(patched)).toMatchObject({
      run: {
        tools: {
          slack: { channels: ["C01", "C02"], actions: ["read", "post"] },
          discord: { connection: "guild", channels: ["123"], actions: ["post"] },
        },
      },
    });
  });

  test("removes the grants when no connection is chosen", () => {
    const form = editable(YAML);
    const patched = patchTriggerYaml(
      YAML,
      patchFirstStep(form, { tools: { slack: { connection: "", channels: "", actions: [] } } }),
    );

    expect(parse(patched)).not.toHaveProperty("run.tools");
  });

  test("points at the channel and action fields that are wrong", () => {
    const form = editable(YAML);
    const errors = triggerFormErrors(
      patchFirstStep(form, {
        tools: { slack: { connection: "team", channels: "general", actions: [] } },
      }),
    );

    expect(errors).toMatchObject({
      "steps.0.tools.slack.actions": "Select at least one action.",
      "steps.0.tools.slack.channels":
        "Enter Slack channel IDs, such as C01234567, separated by commas.",
    });
  });
});

describe("background and auto-archive in the form", () => {
  test("keeps the defaults out of the YAML until the reader changes them", () => {
    const form = editable(YAML);
    expect(form.steps[0]).toMatchObject({ background: false, autoArchive: true });

    const renamed = patchTriggerYaml(YAML, { ...form, name: "renamed" });
    expect(renamed).not.toMatch(/background|auto_archive/u);

    const patched = patchTriggerYaml(
      YAML,
      patchFirstStep(form, { background: true, autoArchive: false }),
    );
    expect(parse(patched)).toMatchObject({ run: { background: true, auto_archive: false } });
  });
});
