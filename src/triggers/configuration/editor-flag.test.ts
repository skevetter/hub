import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { mergeTriggerForm, projectTriggerForm } from "./editor.js";

const YAML = `name: fix-ci
on:
  github.workflow_run_completed:
    connection: acme
    filters:
      repo: acme/app
      conclusions: [failure]
      include_failed_logs: true
      from_users: ["*"]
max_runtime: 1h
run:
  target: { daemon: devbox, cwd: /repo }
  agent: { provider: claude, mode: acceptEdits }
  prompt: Fix it
`;

describe("the failed job logs checkbox", () => {
  it("reads a ticked trigger and writes it back, and drops the filter once unticked", () => {
    const projection = projectTriggerForm(YAML);
    assert.ok(projection.status === "editable", JSON.stringify(projection));
    const form = projection.value;
    assert.equal(form.qualifiers.include_failed_logs, "true");

    const kept = mergeTriggerForm(YAML, form);
    assert.ok(kept.status === "ok");
    assert.match(kept.yaml, /include_failed_logs: true/u);

    const unticked = mergeTriggerForm(YAML, {
      ...form,
      qualifiers: { ...form.qualifiers, include_failed_logs: "" },
    });
    assert.ok(unticked.status === "ok");
    assert.doesNotMatch(unticked.yaml, /include_failed_logs/u);
  });
});
