import assert from "node:assert/strict";
import { describe, it } from "vitest";

import {
  changeStepAction,
  mergeTriggerForm,
  projectTriggerForm,
  type TriggerFormValue,
  type TriggerStepFormValue,
} from "./editor.js";

const YAML = `name: report
enabled: true
on:
  manual.run: {}
target:
  daemon: devbox
  cwd: /workspace
steps:
  # Tell the channel.
  - id: post
    request:
      method: POST
      url: https://slack.com/api/chat.postMessage
      headers:
        authorization: Bearer \${{ paseo.keys.slack }} # stored key
        content-type: application/json
      body:
        channel: C01 # the team
        text: hello
  - id: tell
    notify:
      message: Done
`;

function form(yaml = YAML): TriggerFormValue {
  const projected = projectTriggerForm(yaml);
  assert.equal(projected.status, "editable", JSON.stringify(projected));
  if (projected.status !== "editable") throw new Error("not editable");
  return projected.value;
}

function edited(index: number, patch: Partial<TriggerStepFormValue>): string {
  const value = form();
  const steps = value.steps.map((step, at) => (at === index ? { ...step, ...patch } : step));
  const merged = mergeTriggerForm(YAML, { ...value, steps });
  assert.equal(merged.status, "ok", JSON.stringify(merged));
  return merged.status === "ok" ? merged.yaml : "";
}

describe("request and notify steps in the form", () => {
  it("shows their fields", () => {
    const [post, tell] = form().steps;
    assert.equal(post?.action, "request");
    assert.equal(post?.requestBodyKind, "json");
    assert.equal(post?.maxRuntime, "30s");
    assert.equal(
      post?.requestHeaders,
      "authorization: Bearer ${{ paseo.keys.slack }}\ncontent-type: application/json",
    );
    assert.equal(tell?.notifyMessage, "Done");
  });

  it("changes one body key and keeps the comments around it", () => {
    const body = JSON.stringify({ channel: "C01", text: "bye" });
    assert.equal(edited(0, { requestBody: body }), YAML.replace("text: hello", "text: bye"));
  });

  it("changes one header", () => {
    const headers = "authorization: Bearer ${{ paseo.keys.slack }}\ncontent-type: text/plain";
    assert.equal(
      edited(0, { requestHeaders: headers }),
      YAML.replace("application/json", "text/plain"),
    );
  });

  it("changes a message", () => {
    assert.equal(edited(1, { notifyMessage: "Ready" }), YAML.replace("Done", "Ready"));
  });

  it("turns one kind of step into another without leaving its keys", () => {
    const value = changeStepAction(form(), 0, "notify");
    const steps = value.steps.map((step, at) =>
      at === 0 ? { ...step, notifyMessage: "Sent" } : step,
    );
    const merged = mergeTriggerForm(YAML, { ...value, steps });
    assert.equal(merged.status, "ok", JSON.stringify(merged));
    if (merged.status !== "ok") return;
    assert.doesNotMatch(merged.yaml, /request:|method:/u);
    assert.match(merged.yaml, /- id: post\n\s+notify:\n\s+message: Sent/u);
  });

  it("says what is wrong with a request", () => {
    const value = form();
    const steps = value.steps.map((step, at) =>
      at === 0 ? { ...step, requestUrl: "http://example.test" } : step,
    );
    const merged = mergeTriggerForm(YAML, { ...value, steps });
    assert.equal(merged.status, "incomplete");
    assert.equal(
      merged.status === "incomplete" ? merged.reason : "",
      "Request URL must use https.",
    );
  });
});
