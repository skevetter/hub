import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { memberTimelineData } from "../run-timeline/member-redaction.js";
import { timelineRows } from "./run-timeline-view.js";

const skipped = { status: "skipped", failure: "condition_false" };

describe("a skipped step on the timeline", () => {
  it("reads as skipped for a manager and a member alike, never as a failed run", () => {
    for (const data of [skipped, memberTimelineData("step_finished", skipped)]) {
      const [row] = timelineRows(
        [{ seq: 1, kind: "step_finished", at: "2026-12-26T00:00:00Z", stepId: "checks", data }],
        0,
      );

      assert.equal(row?.detail, "checks - Skipped: its if condition was false.");
    }
  });
});
