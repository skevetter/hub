import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { RunDetailView } from "./run-detail.js";
import type { RunDetailSnapshot } from "./run-events.js";
import { RunResultSection, runResult, type RunResultView } from "./run-result.js";
import { emptyTimeline, runDetailFixture } from "./test-utils/run-detail.js";

const base = runDetailFixture.steps[0];
assert.ok(base);

function step(
  ordinal: number,
  overrides: Partial<RunDetailSnapshot["steps"][number]> = {},
): RunDetailSnapshot["steps"][number] {
  return Object.assign(
    {},
    base,
    {
      id: `step-${String(ordinal)}`,
      stepId: `step${String(ordinal)}`,
      ordinal,
      status: "succeeded" as const,
      startedAt: "2026-11-16T10:00:00.000Z",
      completedAt: "2026-11-16T10:01:00.000Z",
      isAgent: true,
      completion: "explicit_finish" as const,
    },
    overrides,
  );
}

function detail(
  steps: RunDetailSnapshot["steps"],
  run: Partial<RunDetailSnapshot["run"]> = {},
): RunDetailSnapshot {
  return {
    ...runDetailFixture,
    run: Object.assign({}, runDetailFixture.run, run),
    steps,
  };
}

interface KindCase {
  name: string;
  steps: RunDetailSnapshot["steps"];
  terminal: boolean;
  run: Partial<RunDetailSnapshot["run"]>;
  kind: RunResultView["kind"];
}

function kindCases(): KindCase[] {
  const expiredAt = "2026-11-17T00:00:00.000Z";
  return [
    {
      name: "no agent step",
      steps: [step(0, { isAgent: false, output: "x" })],
      terminal: true,
      run: {},
      kind: "hidden",
    },
    {
      name: "no step started",
      steps: [step(0, { startedAt: null, status: "pending" })],
      terminal: true,
      run: {},
      kind: "hidden",
    },
    {
      name: "still running",
      steps: [step(0, { output: "partial" })],
      terminal: false,
      run: {},
      kind: "running",
    },
    {
      name: "a failed run",
      steps: [step(0, { output: "x" })],
      terminal: true,
      run: { failureReason: "Agent crashed" },
      kind: "failed",
    },
    {
      name: "expired output",
      steps: [step(0, { outputExpired: true })],
      terminal: true,
      run: {},
      kind: "expired",
    },
    {
      name: "an expired run",
      steps: [step(0, { output: "x" })],
      terminal: true,
      run: { payloadExpiredAt: expiredAt },
      kind: "expired",
    },
    {
      name: "blank output",
      steps: [step(0, { output: "  " })],
      terminal: true,
      run: {},
      kind: "empty",
    },
    {
      name: "null output",
      steps: [step(0, { output: null })],
      terminal: true,
      run: {},
      kind: "empty",
    },
  ];
}

const text = (view: RunResultView) => (view.kind === "text" ? view.text : view.kind);

describe("run result", () => {
  it("is the output of the last agent step that ran", () => {
    const view = runResult(
      detail([
        step(0, { output: "first" }),
        step(1, { output: "second" }),
        step(2, { output: "never", startedAt: null, status: "skipped" }),
        step(3, { output: { output_tail: "script" }, isAgent: false }),
      ]),
      true,
    );
    assert.equal(text(view), "second");
  });

  it("reads the turn text when completion was inferred, and formats other values as JSON", () => {
    const inferred = step(0, { completion: "inferred_from_turn_end", output: { output: "done" } });
    assert.equal(text(runResult(detail([inferred]), true)), "done");
    const structured = step(0, { output: { verdict: "ship", count: 2 } });
    assert.equal(
      text(runResult(detail([structured]), true)),
      JSON.stringify({ verdict: "ship", count: 2 }, null, 2),
    );
  });

  it.each(kindCases())("is $name", ({ steps, terminal, run, kind }) => {
    assert.equal(runResult(detail(steps, run), terminal).kind, kind);
  });

  it("keeps the failure reason instead of the output of a failed run", () => {
    const view = runResult(
      detail([step(0, { output: "partial" })], { failureReason: "Agent crashed" }),
      true,
    );
    assert.deepEqual(view, { kind: "failed", reason: "Agent crashed" });
  });

  it("cuts a very long result and says so", () => {
    const view = runResult(detail([step(0, { output: "a".repeat(70_000) })]), true);
    assert.equal(view.kind, "text");
    if (view.kind !== "text") return;
    assert.equal(view.text.length, 65_536);
    assert.equal(view.truncated, true);
    const markup = renderToStaticMarkup(createElement(RunResultSection, { view }));
    assert.match(markup, /Showing the first 65,536 characters/u);
  });

  it("shows the result as escaped text with a copy button, or one line saying why not", () => {
    const shown = renderToStaticMarkup(
      createElement(RunResultSection, {
        view: { kind: "text", text: "<i>ok</i>", truncated: false },
      }),
    );
    assert.match(shown, /<h2[^>]*>Result<\/h2>/u);
    assert.match(shown, /&lt;i&gt;ok&lt;\/i&gt;/u);
    assert.match(shown, /aria-label="Copy result"/u);
    const noted = renderToStaticMarkup(
      createElement(RunResultSection, { view: { kind: "running" } }),
    );
    assert.match(noted, /The result appears when the run finishes/u);
    assert.doesNotMatch(noted, /Copy result/u);
    assert.equal(
      renderToStaticMarkup(createElement(RunResultSection, { view: { kind: "hidden" } })),
      "",
    );
  });

  it("sits above the run facts on the run page", () => {
    const finished = {
      ...detail([step(0, { output: "All checks passed" })]),
      timeline: { ...emptyTimeline, status: "succeeded" as const },
    };
    const markup = renderToStaticMarkup(createElement(RunDetailView, { detail: finished }));
    const at = markup.indexOf("All checks passed");
    assert.ok(at > 0);
    assert.ok(at < markup.indexOf(">Source<"));
  });
});
