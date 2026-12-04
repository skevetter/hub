import { describe, expect, it } from "vitest";
import { declaredTriggerEvent } from "./event-key.js";

describe("declaredTriggerEvent", () => {
  it.each([
    ["inline", "name: a\non: manual.run\n", "manual.run"],
    ["nested", "name: a\non:\n  slack.mention:\n    connection: c\n", "slack.mention"],
    ["quoted keys", "on:\n  'github.push': {}\n  \"manual.run\": {}\n", "github.push"],
    ["a list", "on: [schedule.tick, manual.run]\n", "schedule.tick"],
  ])("reads the first event of %s", (_name, yaml, expected) => {
    expect(declaredTriggerEvent(yaml)).toBe(expected);
  });

  it("does not take an event from text after `on`", () => {
    const yaml = 'on:\n  "manual.run": {}\nprogress_message: |\n  internal.customer:\n';
    expect(declaredTriggerEvent(yaml)).toBe("manual.run");
  });

  it.each([
    ["an alias as the key", "x: &event internal.customer\non:\n  *event : {}\n"],
    ["an alias as the first list item", "x: &event internal.customer\non: [*event, manual.run]\n"],
    ["an alias as the value", "x: &event internal.customer\non: *event\n"],
    ["a prompt alias as the key", "prompt: &event internal.customer\non:\n  *event : {}\n"],
    ["an anchored key", "on:\n  &event internal.customer : {}\nenv: { E: *event }\n"],
    ["an anchored list item", "on: [&event internal.customer]\nenv: { E: *event }\n"],
    ["text after the event name", 'on:\n  "manual.run extra": {}\n'],
    ["a document with an error", "on:\n  manual.run: {}\n  manual.run: {}\n"],
  ])("does not take the event from %s", (_name, yaml) => {
    expect(declaredTriggerEvent(yaml)).toBeUndefined();
  });

  it.each([
    ["no on", "name: a\nprompt: |\n  internal.customer:\n"],
    ["a prose value", "on: when it is time\n"],
    ["a mapping with no keys", "on: {}\n"],
    ["invalid yaml", "on: [unclosed\n"],
    ["an empty document", ""],
  ])("returns undefined for %s", (_name, yaml) => {
    expect(declaredTriggerEvent(yaml)).toBeUndefined();
  });
});
