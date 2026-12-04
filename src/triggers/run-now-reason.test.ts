import { describe, expect, it } from "vitest";
import { manualAccess, runNowBlockedReason } from "./run-now-reason.js";

const ready = {
  enabled: true,
  manual: true,
  script: false,
  noCallers: false,
  legacy: false,
  eligibility: { eligible: true } as const,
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

  it("explains a script before audience and the server's answer", () => {
    expect(
      runNowBlockedReason({
        ...ready,
        script: true,
        noCallers: true,
        eligibility: { eligible: false, reason: "invalid_input" },
      }),
    ).toBe(
      "Run now is unavailable for a trigger that runs a script. Scripts run only for an API key bound to an allowed actor.",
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
    expect(
      runNowBlockedReason({
        ...ready,
        noCallers: true,
        eligibility: { eligible: false, reason: "actor_forbidden" },
        canManage,
      }),
    ).toBe(expected);
  });

  it("points a manager of a legacy workflow to the migration guide instead of Edit", () => {
    expect(runNowBlockedReason({ ...ready, noCallers: true, legacy: true })).toBe(
      "Run now is unavailable because no one is allowed to run this trigger. Its legacy workflow is read-only here. Copy its YAML and use the migration guide to replace it.",
    );
  });

  it.each([
    [
      "trigger_not_found",
      "Run now is unavailable because Hub cannot find this trigger's manual event in its active configuration.",
    ],
    ["actor_forbidden", "Run now is unavailable because this trigger doesn't allow your account."],
    [
      "key_actor_required",
      "Run now is unavailable for a trigger that runs a script. Scripts run only for an API key bound to an allowed actor.",
    ],
    [
      "invalid_input",
      "Run now sends no input, and this trigger has a required input without a default. Give the input a default to allow Run now.",
    ],
    [
      "trigger_filters_rejected",
      "Run now sends no input, so this trigger would run with its default inputs, and those do not match its input filters.",
    ],
    ["unverified_email", "Run now is unavailable until you verify your email."],
  ] as const)("explains the server's %s answer", (reason, expected) => {
    expect(runNowBlockedReason({ ...ready, eligibility: { eligible: false, reason } })).toBe(
      expected,
    );
  });

  it("says so when the server could not decide", () => {
    expect(runNowBlockedReason({ ...ready, eligibility: null })).toBe(
      "Run now is unavailable because Hub could not check whether you can run this trigger. Reload the page to try again.",
    );
  });

  it("does not block when the server says the viewer can run it", () => {
    expect(runNowBlockedReason({ ...ready, eligibility: { eligible: true } })).toBeNull();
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
