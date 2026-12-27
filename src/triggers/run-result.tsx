import { CodeBlock, CopyButton } from "../components/app/copy-field.js";
import { Section } from "../components/app/section.js";
import type { RunDetailSnapshot } from "./run-events.js";
import { RunFailure } from "./run-failure.js";
import { unwrappedOutput } from "./run-steps.js";
import { modelCallExplanation } from "../run-timeline/model-call-failure.js";

const RESULT_LIMIT = 64 * 1024;

type Step = RunDetailSnapshot["steps"][number];
type RunFailureWords = Parameters<typeof RunFailure>[0];

export type RunResultView =
  | { kind: "hidden" }
  | { kind: "running" }
  | ({ kind: "failed"; report?: string } & RunFailureWords)
  | { kind: "expired" }
  | { kind: "stopped" }
  | { kind: "empty" }
  | { kind: "text"; text: string; truncated: boolean };

function lastAgentStepThatRan(steps: readonly Step[]): Step | undefined {
  return steps
    .filter((step) => step.isAgent && step.startedAt !== null)
    .sort((a, b) => b.ordinal - a.ordinal)[0];
}

function outputText(step: Step): string {
  const value = unwrappedOutput(step.output, step.isAgent ? step.completion : null);
  if (value === null) return "";
  return typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
}

/** Never ends on half of a surrogate pair, so the shown and copied text stay valid. */
function cutAtLimit(text: string): string {
  if (text.length <= RESULT_LIMIT) return text;
  const high = text.charCodeAt(RESULT_LIMIT - 1);
  const splitsPair = high >= 0xd800 && high <= 0xdbff;
  return text.slice(0, splitsPair ? RESULT_LIMIT - 1 : RESULT_LIMIT);
}

/** A stopped run keeps what its agent had said, which is often what it found. */
function failedResult(words: RunFailureWords, output: Step["output"]): RunResultView {
  const report =
    typeof output === "object" && output !== null && !Array.isArray(output)
      ? output["report"]
      : undefined;
  return typeof report === "string"
    ? { kind: "failed", ...words, report }
    : { kind: "failed", ...words };
}

/**
 * The result is what the last agent step that actually ran produced, never the posted reply.
 * It waits for the run snapshot itself to finish: the live timeline can end before the steps in
 * that snapshot catch up, and an earlier agent's answer must not stand in for the last one's.
 */
export function runResult(detail: RunDetailSnapshot): RunResultView {
  const step = lastAgentStepThatRan(detail.steps);
  if (step === undefined) return { kind: "hidden" };
  const { run } = detail;
  if (run.status === "running") return { kind: "running" };
  if (run.failureReason !== null) {
    const words = run.failure === undefined ? {} : { failure: run.failure };
    const model = modelCallExplanation(run.failureReason);
    return failedResult(
      { reason: run.failureReason, ...words },
      model === undefined ? step.output : null,
    );
  }
  if (step.outputExpired === true) return { kind: "expired" };
  if (step.status === "canceled") return { kind: "stopped" };
  const text = outputText(step);
  if (text.trim() === "") return { kind: "empty" };
  return { kind: "text", text: cutAtLimit(text), truncated: text.length > RESULT_LIMIT };
}

const NOTES = {
  running: "The result appears when the run finishes.",
  expired: "The result expired under this Hub's retention policy.",
  stopped: "The run was stopped before the agent produced a result.",
  empty: "The agent finished without producing output.",
} as const;

export function RunResultSection({ view }: { view: RunResultView }) {
  if (view.kind === "hidden") return null;
  return (
    <Section title="Result">
      <ResultBody view={view} />
    </Section>
  );
}

function ResultBody({ view }: { view: Exclude<RunResultView, { kind: "hidden" }> }) {
  if (view.kind === "text") return <ResultText text={view.text} truncated={view.truncated} />;
  if (view.kind === "failed" && view.report !== undefined) {
    return (
      <div className="grid min-w-0 gap-2 text-sm text-muted-foreground">
        <RunFailure reason={view.reason} failure={view.failure} />
        <p>What the agent had said before the run failed:</p>
        <ResultText text={view.report} truncated={false} />
      </div>
    );
  }
  if (view.kind === "failed") return <RunFailure reason={view.reason} failure={view.failure} />;
  return <p className="text-sm text-muted-foreground">{NOTES[view.kind]}</p>;
}

function ResultText({ text, truncated }: { text: string; truncated: boolean }) {
  return (
    <div className="grid min-w-0 justify-items-start gap-2">
      <CodeBlock label="Run result">{text}</CodeBlock>
      {truncated ? (
        <p className="text-sm text-muted-foreground">Showing the first 65,536 characters.</p>
      ) : null}
      <CopyButton label="result" value={text} />
    </div>
  );
}
