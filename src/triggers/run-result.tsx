import { CodeBlock, CopyButton } from "../components/app/copy-field.js";
import { Section } from "../components/app/section.js";
import type { RunDetailSnapshot } from "./run-events.js";
import { unwrappedOutput } from "./run-steps.js";

const RESULT_LIMIT = 64 * 1024;

type Step = RunDetailSnapshot["steps"][number];

export type RunResultView =
  | { kind: "hidden" }
  | { kind: "running" }
  | { kind: "failed"; reason: string }
  | { kind: "expired" }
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

function stepExpired(step: Step, run: RunDetailSnapshot["run"]): boolean {
  return run.payloadExpiredAt != null || step.outputExpired === true || step.payloadSummary != null;
}

/** The result is what the last agent step that actually ran produced, never the posted reply. */
export function runResult(detail: RunDetailSnapshot, terminal: boolean): RunResultView {
  const step = lastAgentStepThatRan(detail.steps);
  if (step === undefined) return { kind: "hidden" };
  if (!terminal) return { kind: "running" };
  const { run } = detail;
  if (run.failureReason !== null) return { kind: "failed", reason: run.failureReason };
  if (stepExpired(step, run)) return { kind: "expired" };
  const text = outputText(step);
  if (text.trim() === "") return { kind: "empty" };
  return { kind: "text", text: text.slice(0, RESULT_LIMIT), truncated: text.length > RESULT_LIMIT };
}

const NOTES = {
  running: "The result appears when the run finishes.",
  expired: "The result expired under this Hub's retention policy.",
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
  const note = view.kind === "failed" ? view.reason : NOTES[view.kind];
  return <p className="text-sm text-muted-foreground">{note}</p>;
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
