import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { compileTriggerDocument, type TriggerDocumentError } from "./index.js";
import {
  patchTriggerYaml,
  projectTriggerForm,
  triggerFormErrors,
  type TriggerFormValue,
} from "./editor.js";

function document(concurrency: string): string {
  return `
name: deploy
on:
  manual.run:
    filters:
      from_users: [alice]
  github.push:
    connection: acme
    filters:
      repo: acme/app
      from_users: [alice]
${concurrency}
run:
  target:
    daemon: devbox
    cwd: /workspace/app
  agent:
    provider: claude
    mode: bypassPermissions
  prompt: deploy it
  max_runtime: 1h
  idle_timeout: 5m
`;
}

function reports(error: TriggerDocumentError, path: string): boolean {
  return error.issues.some((issue) => issue.path.join(".") === path);
}

describe("concurrency in a trigger document", () => {
  it("gives every event of a trigger the same scope, and queues unless told otherwise", () => {
    const { events } = compileTriggerDocument(document("concurrency:\n  limit: 2"));

    assert.deepEqual(
      events.map((event) => event.concurrency),
      [
        { scope: "deploy", limit: 2, whenFull: "queue" },
        { scope: "deploy", limit: 2, whenFull: "queue" },
      ],
    );
  });

  it("is absent when the document does not ask for it", () => {
    const [event] = compileTriggerDocument(document("")).events;

    assert.equal(event?.concurrency, undefined);
  });

  it("survives an edit made in the form", () => {
    const yaml = document("concurrency:\n  limit: 3\n  when_full: cancel_running").replace(
      /  github\.push:[\s\S]*?from_users: \[alice\]\n/u,
      "",
    );
    const form = projectTriggerForm(yaml);
    assert.ok(form.status === "editable");

    const patched = patchTriggerYaml(yaml, { ...form.value, allowedUsers: "alice, bob" });

    assert.deepEqual(compileTriggerDocument(patched).events[0]?.concurrency, {
      scope: "deploy",
      limit: 3,
      whenFull: "cancel_running",
    });
  });

  it.each([
    ["limit: 0", "concurrency.limit"],
    ["limit: 21", "concurrency.limit"],
    ["limit: 1.5", "concurrency.limit"],
    ["limit: 1\n  when_full: drop", "concurrency.when_full"],
    ["limit: 1\n  wait: 1m", "concurrency"],
    ["limit: 1\n  group: ${{ steps.work.outputs.name }}", "concurrency.group"],
    ["limit: 1\n  group: ${{ paseo.inputs.unknown }}", "concurrency.group"],
  ])("refuses %s", (body, path) => {
    assert.throws(
      () => compileTriggerDocument(document(`concurrency:\n  ${body}`)),
      (error: TriggerDocumentError) => reports(error, path),
    );
  });
});

function readForm(yaml: string): TriggerFormValue {
  const projected = projectTriggerForm(yaml);
  assert.ok(projected.status === "editable");
  return projected.value;
}

describe("concurrency fields in the trigger form", () => {
  const manual = (concurrency: string): string =>
    document(concurrency).replace(/  github\.push:[\s\S]*?from_users: \[alice\]\n/u, "");
  const compiled = (yaml: string) => compileTriggerDocument(yaml).events[0]?.concurrency;

  it("adds the key only once there is a limit", () => {
    const yaml = manual("");
    const value = readForm(yaml);

    const untouched = patchTriggerYaml(yaml, {
      ...value,
      concurrency: { limit: "", group: "deploys", whenFull: "cancel_running" },
    });
    assert.doesNotMatch(untouched, /concurrency/u);

    const limited = patchTriggerYaml(yaml, {
      ...value,
      concurrency: { limit: "2", group: " ", whenFull: "queue" },
    });
    assert.deepEqual(compiled(limited), { scope: "deploy", limit: 2, whenFull: "queue" });
    assert.doesNotMatch(limited, /group|when_full/u);
  });

  it("changes only the keys that were edited", () => {
    const yaml = manual("concurrency:\n  limit: 1 # one deploy at a time\n  when_full: queue");

    const patched = patchTriggerYaml(yaml, {
      ...readForm(yaml),
      concurrency: { limit: "1", group: "production", whenFull: "queue" },
    });

    assert.match(patched, /limit: 1 # one deploy at a time\n {2}when_full: queue/u);
    assert.equal(compiled(patched)?.group, "production");
  });

  it("removes the key when the limit is cleared", () => {
    const yaml = manual("concurrency:\n  limit: 4\n  group: production");

    const patched = patchTriggerYaml(yaml, {
      ...readForm(yaml),
      concurrency: { limit: "", group: "production", whenFull: "queue" },
    });

    assert.equal(compiled(patched), undefined);
  });

  it.each(["0", "21", "1.5", "two"])("reports a limit of %s", (limit) => {
    const errors = triggerFormErrors({
      ...readForm(manual("")),
      concurrency: { limit, group: "", whenFull: "queue" },
    });

    assert.equal(errors.concurrency, "Use a whole number from 1 to 20.");
  });
});
