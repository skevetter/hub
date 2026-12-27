import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { describeTriggerYaml } from "./describe.js";
import { compileTriggerDocument } from "./index.js";
import {
  changeStepAction,
  createTriggerYaml,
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

const GITHUB = YAML.replace(
  "    request:",
  `    github:
      connection: acme
      repositories: [acme/app] # only this repository
      permissions: { pull_requests: write } # open drafts
      duration: 1m
    request:`,
)
  .replace("https://slack.com/api/chat.postMessage", "https://api.github.com/repos/acme/app/pulls")
  .replace("paseo.keys.slack", "paseo.connections.acme.token");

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

  it("saves a scoped request in a new document and preserves it when editing an existing one", () => {
    const value = form(GITHUB);
    const [post] = value.steps;
    assert.ok(post);
    assert.equal(post.githubConnection, "acme");
    assert.equal(post.githubRepositories, "acme/app");
    assert.equal(post.githubDuration, "1m");
    const [compiled] = compileTriggerDocument(createTriggerYaml(value)).events[0]?.steps ?? [];
    assert.ok(compiled?.kind === "request");
    assert.deepEqual(compiled.github, {
      connection: "acme",
      repositories: ["acme/app"],
      permissions: { pull_requests: "write" },
      durationMs: 60_000,
    });

    const steps = value.steps.with(0, { ...post, githubDuration: "2m" });
    assert.deepEqual(mergeTriggerForm(GITHUB, { ...value, steps }), {
      status: "ok",
      yaml: GITHUB.replace("duration: 1m", "duration: 2m"),
    });
    assert.match(describeTriggerYaml(GITHUB) ?? "", /with scoped GitHub access for post/u);
  });

  it("adds and removes GitHub access without removing the request's token reference", () => {
    const unscoped = GITHUB.replace(/    github:\n(?: {6}.*\n)+/u, "");
    const value = form(unscoped);
    const [post] = value.steps;
    assert.ok(post);
    const steps = value.steps.with(0, {
      ...post,
      githubConnection: "acme",
      githubRepositories: "acme/app",
      githubPermissions: '{"pull_requests":"write"}',
    });
    const scoped = mergeTriggerForm(unscoped, { ...value, steps });
    assert.equal(scoped.status, "ok");
    assert.match(scoped.yaml, /github:\n\s+connection: acme/u);
    assert.match(scoped.yaml, /paseo\.connections\.acme\.token/u);

    const added = form(scoped.yaml);
    const [request] = added.steps;
    assert.ok(request);
    assert.deepEqual(
      mergeTriggerForm(scoped.yaml, {
        ...added,
        steps: added.steps.with(0, { ...request, githubConnection: "" }),
      }),
      { status: "ok", yaml: unscoped },
    );
  });

  it("drops request authority when the request becomes a notification", () => {
    const value = changeStepAction(form(GITHUB), 0, "notify");
    const [post] = value.steps;
    assert.ok(post);
    const merged = mergeTriggerForm(GITHUB, {
      ...value,
      steps: value.steps.with(0, { ...post, notifyMessage: "Sent" }),
    });
    assert.equal(merged.status, "ok");
    assert.doesNotMatch(merged.yaml, /github:|request:/u);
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
