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

type Step = RunDetailSnapshot["steps"][number];
type Run = RunDetailSnapshot["run"];

function step(ordinal: number, overrides: Partial<Step> = {}): Step {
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

function detail(steps: Step[], run: Partial<Run> = {}): RunDetailSnapshot {
  return {
    ...runDetailFixture,
    run: Object.assign({}, runDetailFixture.run, { status: "succeeded" as const }, run),
    steps,
  };
}

interface KindCase {
  name: string;
  steps: Step[];
  run: Partial<Run>;
  kind: RunResultView["kind"];
}

function kindCases(): KindCase[] {
  const summary = {
    version: 1 as const,
    stepKey: "review",
    status: "succeeded" as const,
    durationMs: 1000,
    hadOutput: false,
    exitCode: null,
    truncated: false,
    provider: null,
    model: null,
    failureCode: null,
  };
  return [
    {
      name: "no agent step",
      steps: [step(0, { isAgent: false, output: "x" })],
      run: {},
      kind: "hidden",
    },
    {
      name: "no step started",
      steps: [step(0, { startedAt: null, status: "pending" })],
      run: {},
      kind: "hidden",
    },
    {
      name: "a running run",
      steps: [step(0, { output: "partial" })],
      run: { status: "running" },
      kind: "running",
    },
    {
      name: "a failed run",
      steps: [step(0, { output: "x" })],
      run: { status: "failed", failureReason: "Agent crashed" },
      kind: "failed",
    },
    { name: "expired output", steps: [step(0, { outputExpired: true })], run: {}, kind: "expired" },
    {
      name: "expired with no output ever",
      steps: [step(0, { outputExpired: false, payloadSummary: summary })],
      run: { payloadExpiredAt: "2026-11-17T00:00:00.000Z" },
      kind: "empty",
    },
    {
      name: "an agent that was stopped",
      steps: [step(0, { status: "canceled", output: null })],
      run: { status: "canceled" },
      kind: "stopped",
    },
    { name: "blank output", steps: [step(0, { output: "  " })], run: {}, kind: "empty" },
    { name: "null output", steps: [step(0, { output: null })], run: {}, kind: "empty" },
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
    );
    assert.equal(text(view), "second");
  });

  it("shows what a failed run's agent had said", () => {
    const view = runResult(
      detail([step(0, { output: { status: "failed", reason: "x", report: "add() is wrong" } })], {
        status: "failed",
        failureReason: "x",
      }),
    );
    assert.deepEqual(view, { kind: "failed", reason: "x", report: "add() is wrong" });
  });

  it("renders only the fixed model failure and advice when an agent echoed its error", () => {
    const view = runResult(
      detail([step(0, { output: { report: "private API error" } })], {
        status: "failed",
        failureReason: "model_authentication_failed",
      }),
    );
    const html = renderToStaticMarkup(<RunResultSection view={view} />);
    assert.match(html, /The model service refused the sign-in or API key\./u);
    assert.match(html, /Sign in again on the daemon or check the API key it uses\./u);
    assert.doesNotMatch(html, /private API error|model_authentication_failed/u);
  });

  it("keeps a finished agent's output when Stop only interrupted a later script", () => {
    const view = runResult(
      detail(
        [
          step(0, { output: "answer" }),
          step(1, { isAgent: false, status: "canceled", output: null }),
        ],
        { status: "canceled" },
      ),
    );
    assert.equal(text(view), "answer");
  });

  it("waits for the run snapshot to finish, not the live timeline", () => {
    const view = runResult(
      detail(
        [step(0, { output: "first agent" }), step(1, { startedAt: null, status: "pending" })],
        {
          status: "running",
        },
      ),
    );
    assert.equal(view.kind, "running");
  });

  it("reads the turn text when completion was inferred, and formats other values as JSON", () => {
    const inferred = step(0, { completion: "inferred_from_turn_end", output: { output: "done" } });
    assert.equal(text(runResult(detail([inferred]))), "done");
    const structured = step(0, { output: { verdict: "ship", count: 2 } });
    assert.equal(
      text(runResult(detail([structured]))),
      JSON.stringify({ verdict: "ship", count: 2 }, null, 2),
    );
  });

  it.each(kindCases())("is $name", ({ steps, run, kind }) => {
    assert.equal(runResult(detail(steps, run)).kind, kind);
  });

  it("keeps the failure reason instead of the output of a failed run", () => {
    const view = runResult(
      detail([step(0, { output: "partial" })], {
        status: "failed",
        failureReason: "Agent crashed",
      }),
    );
    assert.deepEqual(view, { kind: "failed", reason: "Agent crashed" });
  });

  it("cuts a very long result and says so", () => {
    const view = runResult(detail([step(0, { output: "a".repeat(70_000) })]));
    assert.equal(view.kind, "text");
    if (view.kind !== "text") return;
    assert.equal(view.text.length, 65_536);
    assert.equal(view.truncated, true);
    const markup = renderToStaticMarkup(createElement(RunResultSection, { view }));
    assert.match(markup, /Showing the first 65,536 characters/u);
  });

  it("does not cut a surrogate pair in half", () => {
    const view = runResult(detail([step(0, { output: `${"a".repeat(65_535)}\u{1F600}tail` })]));
    assert.equal(view.kind, "text");
    if (view.kind !== "text") return;
    assert.equal(view.text, "a".repeat(65_535));
    assert.equal(view.truncated, true);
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
    for (const [kind, line] of [
      ["running", /The result appears when the run finishes/u],
      ["stopped", /The run was stopped before the agent produced a result/u],
      ["empty", /finished without producing output/u],
    ] as const) {
      const noted = renderToStaticMarkup(createElement(RunResultSection, { view: { kind } }));
      assert.match(noted, line);
      assert.doesNotMatch(noted, /Copy result/u);
    }
    assert.equal(
      renderToStaticMarkup(createElement(RunResultSection, { view: { kind: "hidden" } })),
      "",
    );
  });

  it("sits between the prompt and the run facts on the run page", () => {
    const finished = {
      ...detail([step(0, { output: "All checks passed" })]),
      timeline: { ...emptyTimeline, status: "succeeded" as const },
    };
    const markup = renderToStaticMarkup(createElement(RunDetailView, { detail: finished }));
    const prompt = markup.indexOf(">Prompt<");
    const result = markup.indexOf("All checks passed");
    const facts = markup.indexOf('data-summary="Run"');
    assert.ok(prompt >= 0);
    assert.ok(prompt < result);
    assert.ok(result < facts);
  });

  it("does not show an earlier agent's answer while the run snapshot is still running", () => {
    const stale = {
      ...detail(
        [step(0, { output: "first agent" }), step(1, { startedAt: null, status: "pending" })],
        {
          status: "running",
        },
      ),
      timeline: { ...emptyTimeline, status: "succeeded" as const },
    };
    const markup = renderToStaticMarkup(createElement(RunDetailView, { detail: stale }));
    assert.match(markup, /The result appears when the run finishes/u);
    assert.doesNotMatch(markup, /aria-label="Copy result"/u);
  });
});
