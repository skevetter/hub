import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { RunDetailView } from "./run-detail.js";
import type { RunDetailSnapshot } from "./run-events.js";
import { runDetailFixture } from "./test-utils/run-detail.js";

type Status = RunDetailSnapshot["steps"][number]["status"];

function show(status: Status, costUsd: number | null) {
  const usage = { inputTokens: null, cachedInputTokens: null, outputTokens: null, costUsd };
  const steps = runDetailFixture.steps.map((step) => ({ ...step, status, usage }));
  const detail = { ...runDetailFixture, steps };
  return renderToStaticMarkup(createElement(RunDetailView, { detail }));
}

describe("run cost", () => {
  it("says what a stopped agent's unreported cost counts as", () => {
    assert.match(show("failed", null), /spending limits count that as \$0\./u);
  });

  const quiet: [Status, number | null][] = [
    ["running", null],
    ["succeeded", null],
    ["failed", 0.5],
  ];

  it.each(quiet)("adds nothing to a %s step costing %s", (status, costUsd) => {
    assert.doesNotMatch(show(status, costUsd), /spending limits/u);
  });
});
