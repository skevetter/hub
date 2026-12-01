import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { DroppedEventRow } from "../db/types.js";
import { reviewTarget } from "./dropped-activity-panel.js";

const event: DroppedEventRow = {
  id: "event",
  receivedAt: "2026-12-01T00:00:00.000Z",
  provider: "github",
  source: "github.issue_comment",
  workspaceOrRepo: "example/workspace",
  reason: "trigger_filters_rejected",
  triggerId: "trigger-1",
};

describe("the review link on a dropped event", () => {
  it("opens the editor for someone who can save the trigger", () => {
    assert.equal(
      reviewTarget("acme", event, true).to,
      "/o/$organizationSlug/triggers/$triggerId/edit",
    );
  });

  it("stops a member at the read view", () => {
    assert.equal(reviewTarget("acme", event, false).to, "/o/$organizationSlug/triggers/$triggerId");
  });

  it("opens the trigger list for an event that no trigger handled", () => {
    const unbound = { ...event, triggerId: null };
    assert.equal(reviewTarget("acme", unbound, true).to, "/o/$organizationSlug/triggers");
    assert.equal(reviewTarget("acme", unbound, false).to, "/o/$organizationSlug/triggers");
  });
});
