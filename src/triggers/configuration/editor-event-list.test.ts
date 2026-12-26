import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { addTriggerEvent, mergeTriggerForm, projectTriggerForm } from "./editor.js";
import { removeEvent, withSharedAudience } from "./editor-event-list.js";

const YAML = `name: review
enabled: true
on:
  # A new pull request.
  github.pull_request_created:
    connection: acme
    filters:
      repo: acme/webapp
      from_users: [ alice ]
  # One marked ready.
  github.pull_request_ready_for_review:
    connection: acme
    filters:
      repo: acme/webapp # here
      from_users: [ alice ]
run:
  target:
    daemon: devbox
    cwd: /workspace
  agent:
    provider: claude/sonnet
    mode: default
  prompt: Review it.
  max_runtime: 30m
`;

function form(yaml = YAML) {
  const projected = projectTriggerForm(yaml);
  assert.equal(projected.status, "editable", JSON.stringify(projected));
  if (projected.status !== "editable") throw new Error("not editable");
  return projected.value;
}

function merged(value: ReturnType<typeof form>, yaml = YAML): string {
  const result = mergeTriggerForm(yaml, value);
  assert.equal(result.status, "ok", JSON.stringify(result));
  return result.status === "ok" ? result.yaml : "";
}

function otherReason(yaml: string): string {
  const projected = projectTriggerForm(yaml);
  return projected.status === "yaml_only" ? projected.reason : "editable";
}

describe("several events in the form", () => {
  it("shows each event and saves unchanged", () => {
    assert.equal(form().otherEvents?.length, 1);
    assert.equal(merged(form()), YAML);
  });

  it("changes one event's repository and nothing else", () => {
    const value = form();
    const otherEvents = value.otherEvents?.map((event) => ({
      ...event,
      qualifiers: { ...event.qualifiers, repo: "acme/api" },
    }));
    assert.equal(
      merged({ ...value, otherEvents: otherEvents ?? [] }),
      YAML.replace("acme/webapp # here", "acme/api # here"),
    );
  });

  it("writes a shared audience to every event", () => {
    const value = form();
    const next = withSharedAudience(value, { ...value, allowedUsers: "bob" });
    assert.equal(merged(next).match(/from_users: \[ bob \]/gu)?.length, 2);
  });

  it("removes either event and keeps the other as written", () => {
    const second = merged(removeEvent(form(), 0));
    assert.doesNotMatch(second, /pull_request_created/u);
    assert.match(second, /# here/u);
    const first = merged(removeEvent(form(), 1));
    assert.doesNotMatch(first, /ready_for_review/u);
    assert.match(first, /# A new pull request\./u);
  });

  it("adds an event on the same repository and audience", () => {
    const next = merged(addTriggerEvent(form()));
    assert.equal(projectTriggerForm(next).status, "editable");
    assert.equal(form(next).otherEvents?.length, 2);
    assert.ok(next.startsWith(YAML.slice(0, YAML.indexOf("run:"))), next);
  });

  it("adds to a trigger with one event", () => {
    const one = merged(removeEvent(form(), 1));
    const value = form(one);
    const next = merged(addTriggerEvent(value), one);
    assert.equal(form(next).otherEvents?.length, 1);
  });

  it("changes an event's type in place", () => {
    const value = form();
    const otherEvents = value.otherEvents?.map((event) => ({
      ...event,
      event: "github.push" as const,
    }));
    const next = merged({ ...value, otherEvents: otherEvents ?? [] });
    assert.equal(next, YAML.replace("pull_request_ready_for_review", "push"));
  });

  it("says in words why other documents stay YAML", () => {
    assert.equal(
      otherReason(YAML.replace("connection: acme", "connection: other")),
      "These events use different connections.",
    );
    assert.equal(
      otherReason(YAML.replace("on:\n", "on:\n  manual.run: {}\n")),
      "These events come from different services.",
    );
  });
});
