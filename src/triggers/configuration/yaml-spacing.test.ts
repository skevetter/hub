import { parseDocument } from "yaml";
import { describe, expect, it } from "vitest";
import { withEnabled } from "../enabled.js";
import { mergeTriggerForm, projectTriggerForm } from "./editor.js";
import { writeKeepingSpacing } from "./yaml-spacing.js";

const trigger = `name: nightly
enabled: false
on:
  manual.run:
    filters: { from_users: [alice, "bob"] }
run:
  target: { daemon: [one, two], cwd: /srv/app }
  agent: { provider: claude, model: sonnet, mode: bypassPermissions }
  prompt: |
    Keep [ this ] as written.
`;

describe("saving a change", () => {
  it("leaves untouched lists as authored when the trigger is turned on", () => {
    expect(withEnabled(trigger, true)).toBe(trigger.replace("enabled: false", "enabled: true"));
  });

  it("leaves untouched lists as authored when the form is saved", () => {
    const projected = projectTriggerForm(trigger);
    if (projected.status !== "editable") throw new Error(projected.reason);

    expect(mergeTriggerForm(trigger, { ...projected.value, name: "weekly" })).toEqual({
      status: "ok",
      yaml: trigger.replace("name: nightly", "name: weekly"),
    });
  });

  it("never changes what a string says to match an authored line", () => {
    const source = 'note: |\n  [a]\nother: "x"\n';
    const document = parseDocument(source);
    document.set("note", "[ a ]\n");

    const written = writeKeepingSpacing(source, document);

    expect(parseDocument(written).get("note")).toBe("[ a ]\n");
  });
});
