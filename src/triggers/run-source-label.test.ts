import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { GITHUB_TRIGGER_SOURCE_NAMES } from "./github/classification.js";
import { runSourceLabel } from "./run-source-label.js";

describe("runSourceLabel", () => {
  it("names each supported receipt source", () => {
    for (const source of GITHUB_TRIGGER_SOURCE_NAMES) {
      assert.equal(runSourceLabel(source, "github"), "GitHub");
    }
    for (const source of ["linear.issue", "linear.comment"]) {
      assert.equal(runSourceLabel(source, "linear"), "Linear");
    }
    assert.equal(runSourceLabel("github.notification", "github_notification"), "GitHub");
    assert.equal(runSourceLabel("slack.mention", "slack"), "Slack");
    assert.equal(runSourceLabel("discord.mention", "discord"), "Discord");
    assert.equal(runSourceLabel("schedule.tick", "schedule"), "Schedule");
    assert.equal(runSourceLabel("manual.run", "manual"), "Run now");
    assert.equal(runSourceLabel("manual.run", "manual", { viaApi: true }), "API");
    assert.equal(runSourceLabel("webhook.received", "manual"), "Webhook");
  });

  it("falls back to the provider label rather than the source", () => {
    assert.equal(runSourceLabel("unknown.event", "slack"), "Slack");
    assert.equal(runSourceLabel("unknown.event", "manual"), "Manual");
    assert.equal(runSourceLabel("unknown.event", "github_notification"), "GitHub notifications");
  });
});
