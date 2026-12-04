import { describe, expect, it } from "vitest";
import { manualAccess, runNowBlockedReason } from "./run-now-reason.js";

const ready = {
  enabled: true,
  manual: true,
  script: false,
  noCallers: false,
  legacy: false,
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

  it("explains a script before the audience", () => {
    expect(runNowBlockedReason({ ...ready, script: true, noCallers: true })).toBe(
      "Run now is unavailable for a trigger that runs a script. Start it from the API with a key bound to an allowed actor.",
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
    expect(runNowBlockedReason({ ...ready, noCallers: true, canManage })).toBe(expected);
  });

  it("points a manager of a legacy workflow to the migration guide instead of Edit", () => {
    expect(runNowBlockedReason({ ...ready, noCallers: true, legacy: true })).toBe(
      "Run now is unavailable because no one is allowed to run this trigger. Its legacy workflow is read-only here. Copy its YAML and use the migration guide to replace it.",
    );
  });

  it("leaves a legacy workflow runnable when it has an audience", () => {
    expect(runNowBlockedReason({ ...ready, legacy: true })).toBeNull();
  });

  it.each([true, false])("returns null for an available trigger for manager %s", (canManage) => {
    expect(runNowBlockedReason({ ...ready, canManage })).toBeNull();
  });
});

describe("manual access", () => {
  it.each([
    [{ enabled: true, noCallers: false, reason: null }, "run-now"],
    [{ enabled: true, noCallers: false, reason: "a script" }, "webhook"],
    [{ enabled: false, noCallers: false, reason: "off" }, "none"],
    [{ enabled: true, noCallers: true, reason: "nobody" }, "none"],
  ] as const)("is decided by %j", (options, expected) => {
    expect(manualAccess(options)).toBe(expected);
  });
});
