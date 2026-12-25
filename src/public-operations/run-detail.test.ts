import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { ActivityRunDetail } from "../projects/activity-run-view.js";
import { explainedRunDetail } from "./run-detail.js";

function step(overrides: Partial<ActivityRunDetail["steps"][number]> = {}) {
  return {
    id: "step-run",
    stepId: "triage",
    ordinal: 0,
    status: "succeeded" as const,
    startedAt: null,
    completedAt: null,
    output: { status: "succeeded" },
    failureReason: null,
    isAgent: true,
    completion: "explicit_finish" as const,
    ...overrides,
  };
}

function detail(steps: ActivityRunDetail["steps"], payloadExpiredAt: string | null = null) {
  return {
    run: {
      id: "run",
      provider: "github" as const,
      source: "github.issue_opened",
      repo: null,
      receivedAt: "2026-01-01T00:00:00.000Z",
      configuredTriggerName: "triage",
      prompt: null,
      payloadExpiredAt,
      createdAt: "2026-01-01T00:00:00.000Z",
      completedAt: null,
      outcome: "accepted" as const,
      status: "succeeded" as const,
      failureReason: null,
    },
    steps,
  };
}

describe("run details for an agent", () => {
  it("returns what the agent said and what it cost", () => {
    const usage = { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, costUsd: 0.25 };

    const view = explainedRunDetail(detail([step({ usage })]), [
      { result: { status: "succeeded", report: "Labelled the issue." } },
    ]);

    assert.equal(view.steps[0]?.agentReply, "Labelled the issue.");
    assert.deepEqual(view.steps[0]?.usage, usage);
    assert.equal(view.costUsd, 0.25);
    assert.deepEqual(view.notes, [
      "prompt: Hub holds no message text for this run. The agent's instructions are in the trigger's YAML",
    ]);
  });

  it("says why fields are empty without blaming retention for what was never kept", () => {
    const view = explainedRunDetail(detail([step()]), [{ result: { status: "succeeded" } }]);

    assert.equal(view.costUsd, null);
    assert.ok(view.notes.some((note) => note.startsWith("steps.triage.agentReply: Hub kept")));
    assert.ok(view.notes.every((note) => !note.includes("retention")));
  });

  it("names retention once it has removed the text", () => {
    const view = explainedRunDetail(
      detail([step({ output: null, outputExpired: true })], "2026-02-01T00:00:00.000Z"),
      [{ result: null }],
    );

    assert.ok(
      view.notes.includes(
        "steps.triage.agentReply: removed by retention at 2026-02-01T00:00:00.000Z",
      ),
    );
  });
});
