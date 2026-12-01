import { describe, expect, it } from "vitest";
import { runNowBlockedReason, triggerHasScriptStep } from "./run-now-reason.js";

const ready = {
  enabled: true,
  manual: true,
  script: false,
  noCallers: false,
  blockers: [],
  canManage: true,
};

describe("run now blocked reason", () => {
  it.each([
    [true, "Run now is unavailable because this trigger is off. Turn it on from Edit."],
    [
      false,
      "Run now is unavailable because this trigger is off. An organization admin can turn it on.",
    ],
  ])("explains an off trigger to manager %s first", (canManage, expected) => {
    expect(
      runNowBlockedReason({
        ...ready,
        enabled: false,
        manual: false,
        script: true,
        noCallers: true,
        canManage,
      }),
    ).toBe(expected);
  });

  it("explains a non-manual trigger before other blockers", () => {
    expect(runNowBlockedReason({ ...ready, manual: false, script: true, noCallers: true })).toBe(
      "Run now is only for triggers with a manual event. This one starts when its configured event arrives.",
    );
  });

  it("explains a script before audience and conversion blockers", () => {
    expect(
      runNowBlockedReason({ ...ready, script: true, noCallers: true, blockers: ["other"] }),
    ).toBe(
      "Run now is unavailable for a trigger that runs a script. Start it from the API with a key.",
    );
  });

  it.each([
    [
      true,
      "Run now is unavailable because no one is allowed to run this trigger. Add allowed users in Edit.",
    ],
    [
      false,
      "Run now is unavailable because no one is allowed to run this trigger. An organization admin can change that.",
    ],
  ])("explains an empty audience to manager %s", (canManage, expected) => {
    expect(runNowBlockedReason({ ...ready, noCallers: true, blockers: ["other"], canManage })).toBe(
      expected,
    );
  });

  it("shows only the first conversion blocker", () => {
    expect(
      runNowBlockedReason({
        ...ready,
        blockers: ["trigger has multiple steps", "run is conditional"],
      }),
    ).toBe("Run now is unavailable because this trigger is blocked: trigger has multiple steps.");
  });

  it.each([true, false])("returns null for an available trigger for manager %s", (canManage) => {
    expect(runNowBlockedReason({ ...ready, canManage })).toBeNull();
  });
});

describe("script step detection", () => {
  const prefix = "name: task\non:\n  manual.run: {}\n";
  it.each([
    [`${prefix}run:\n  target: { daemon: devbox, cwd: /work }\n  script: echo ok\n`, true],
    [
      `${prefix}target: { daemon: devbox, cwd: /work }\nsteps:\n  - id: build\n    script: echo ok\n  - id: review\n    agent: { provider: codex }\n    prompt: Review\n`,
      true,
    ],
    [
      `${prefix}run:\n  target: { daemon: devbox, cwd: /work }\n  agent: { provider: codex }\n  prompt: Review\n`,
      false,
    ],
    ["invalid: [", false],
  ])("checks authored YAML", (yaml, expected) => {
    expect(triggerHasScriptStep(yaml)).toBe(expected);
  });
});
