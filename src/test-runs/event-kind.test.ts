import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { eventKind, eventSources } from "./event-kind.js";

describe("the sources a trigger's events arrive as", () => {
  it("maps each event to the webhook which carries it", () => {
    assert.deepEqual(
      eventSources([
        "github.pull_request_created",
        "github.pull_request_ready_for_review",
        "github.workflow_run_completed",
        "github.push",
        "slack.mention",
        "linear.issue_assigned",
      ]),
      [
        "github.pull_request",
        "github.workflow_run",
        "github.push",
        "slack.mention",
        "linear.issue",
      ],
    );
  });

  it("reads every source when it does not know an event", () => {
    assert.equal(eventSources(["github.push", "github.something_new"]), undefined);
  });
});

describe("what happened", () => {
  const cases: [string, unknown, string][] = [
    ["github.pull_request", { action: "opened" }, "Pull request opened"],
    [
      "github.pull_request",
      { action: "labeled", label: { name: "bug" } },
      "Pull request labeled bug",
    ],
    ["github.pull_request", { action: "synchronize" }, "Pull request updated with new commits"],
    ["github.issues", { action: "opened" }, "Issue opened"],
    ["github.issue_comment", { issue: { pull_request: {} } }, "Pull request comment"],
    ["github.issue_comment", { issue: {} }, "Issue comment"],
    [
      "github.workflow_run",
      { workflow_run: { name: "CI", head_branch: "main" } },
      "CI workflow on main",
    ],
    ["github.workflow_run", {}, "Workflow"],
    ["github.push", { ref: "refs/heads/main" }, "Push to main"],
    ["slack.mention", {}, "Slack mention"],
    ["something.else", {}, "something.else"],
  ];
  it.each(cases)("%s %j reads %s", (source, payload, expected) => {
    assert.equal(eventKind(source, { payload }), expected);
  });
});
