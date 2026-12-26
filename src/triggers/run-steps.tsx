import { useCallback, useMemo, useState, type ReactNode } from "react";
import { rangeAt, type RepeatRange } from "../config/repeat.js";
import { retryDelayMs } from "../config/retry.js";
import { CodeBlock } from "../components/app/copy-field.js";
import { PHONE_LINK } from "../components/app/phone-link.js";
import { cn } from "../lib/utils.js";
import { formatDuration } from "../components/app/duration.js";
import { DataCell, DataRow, DataTable } from "../components/app/data-table.js";
import { Disclosure } from "../components/app/disclosure.js";
import { RelativeTime } from "../components/app/relative-time.js";
import { Section } from "../components/app/section.js";
import { StateBlock } from "../components/app/state-block.js";
import { runState, waitStepState } from "../components/app/state-label.js";
import type { ActivityRunDetail as RunDetail } from "../projects/activity-run-view.js";
import { formatCost, formatTokens } from "../usage/format.js";
import { isScriptStepOutput, ScriptStepOutput } from "../projects/script-step-output.js";
import {
  readApprovalAnswer,
  readGitHubChecksResult,
  readWaitingStep,
  type CheckRun,
  type GitHubChecksResult,
  type WaitingChecks,
} from "../workflows/wait-output.js";
import type { RunEvent } from "./run-events.js";
import { RunFailure } from "./run-failure.js";
import type { StepRetry } from "./run-passes.js";

const OPEN_LINK = cn("block w-fit text-xs text-link underline underline-offset-4", PHONE_LINK);
const OUTPUT_LIMIT = 64 * 1024;
const STEP_COLUMNS = [
  { header: "Status", lead: true },
  { header: "Step", fill: true, wrap: true },
  { header: "Started" },
  { header: "Completed" },
  { header: "Output", fill: true, wrap: true },
  { header: "Failure reason", fill: true, wrap: true },
];
const EMPTY_STEPS = { title: "No steps" };
const NO_STEPS: RunDetail["steps"] = [];
const NO_RANGES: readonly RepeatRange[] = [];
const NO_RETRIES: readonly StepRetry[] = [];
const NO_EVENTS_BY_STEP: ReadonlyMap<string, RunEvent> = new Map();

type Step = RunDetail["steps"][number];

export function RunSteps({
  detail,
  events,
  terminal,
}: {
  /** The steps, and for a run whose steps ran more than once, the earlier rows and why. */
  detail: Pick<RunDetail, "steps" | "earlierSteps"> & {
    repeats?: readonly RepeatRange[];
    retries?: readonly StepRetry[];
  };
  events: readonly RunEvent[];
  terminal: boolean;
}) {
  const { steps, earlierSteps = NO_STEPS, repeats = NO_RANGES, retries = NO_RETRIES } = detail;
  // A pass shows the last attempt of each step; the attempts before it sit under that row.
  const passSteps = finalAttempts(earlierSteps, steps);
  const attempts = useMemo(
    () => ({ earlier: earlierSteps, retries, terminal }),
    [earlierSteps, retries, terminal],
  );
  const live = new Map<string, RunEvent>();
  for (const event of events)
    if (event.kind === "step_started" || event.kind === "step_finished")
      live.set(event.stepId, event);
  // With one agent the run's own summary already says what it used.
  const showUsage = [...earlierSteps, ...steps].filter((step) => step.isAgent).length > 1;
  return (
    <Section title="Steps">
      <StepTable
        label="Run steps"
        steps={steps}
        live={live}
        terminal={terminal}
        showUsage={showUsage}
        passNotes={passNotes(steps, passSteps, repeats)}
        attempts={attempts}
      />
      {earlierPasses(passSteps, repeats).map((pass) => (
        <EarlierPass key={pass.key} title={pass.title} id={pass.key}>
          <StepTable
            label={pass.title}
            steps={pass.steps}
            live={NO_EVENTS_BY_STEP}
            terminal
            showUsage={showUsage}
            attempts={attempts}
          />
        </EarlierPass>
      ))}
    </Section>
  );
}

function EarlierPass({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Disclosure id={id} open={open} onOpenChange={setOpen} title={title}>
      {children}
    </Disclosure>
  );
}

/** What the rows of the steps table need to say about attempts. */
interface Attempts {
  earlier: RunDetail["steps"];
  retries: readonly StepRetry[];
  terminal: boolean;
}

const samePass = (a: Step, b: Step) =>
  a.ordinal === b.ordinal && (a.iteration ?? 1) === (b.iteration ?? 1);

/** The rows of `earlier` which no later attempt of the same pass replaced. */
function finalAttempts(earlier: RunDetail["steps"], current: RunDetail["steps"]) {
  const rows = [...earlier, ...current];
  return earlier.filter(
    (step) => !rows.some((row) => samePass(row, step) && (row.attempt ?? 1) > (step.attempt ?? 1)),
  );
}

function attemptsBefore(step: Step, { earlier }: Attempts) {
  return earlier.filter((row) => samePass(row, step) && (row.attempt ?? 1) < (step.attempt ?? 1));
}

/** "Pass 2 of 3" by step row, for the steps of a range which has run more than once. */
function passNotes(
  steps: RunDetail["steps"],
  earlier: RunDetail["steps"],
  repeats: readonly RepeatRange[],
) {
  const notes = new Map<string, string>();
  for (const step of steps) {
    const range = rangeAt(repeats, step.ordinal);
    if (range === undefined || !earlier.some((row) => row.ordinal === step.ordinal)) continue;
    notes.set(step.id, `Pass ${step.iteration ?? 1} of ${range.max}`);
  }
  return notes;
}

/** The finished passes, one group for each pass of each range. */
function earlierPasses(earlier: RunDetail["steps"], repeats: readonly RepeatRange[]) {
  const groups = new Map<string, { key: string; title: string; steps: RunDetail["steps"] }>();
  for (const step of earlier) {
    const range = rangeAt(repeats, step.ordinal);
    const iteration = step.iteration ?? 1;
    const key = `pass-${range?.from ?? 0}-${iteration}`;
    let group = groups.get(key);
    if (group === undefined) {
      // With one range the number says it all; with several, name where each one starts.
      const where = repeats.length > 1 ? `, from step ${(range?.from ?? 0) + 1}` : "";
      group = { key, title: `Pass ${iteration}${where}`, steps: [] };
      groups.set(key, group);
    }
    group.steps.push(step);
  }
  return [...groups.values()];
}

function StepTable({
  label,
  steps,
  live,
  terminal,
  showUsage,
  passNotes: notes,
  attempts,
}: {
  label: string;
  steps: RunDetail["steps"];
  live: ReadonlyMap<string, RunEvent>;
  terminal: boolean;
  showUsage: boolean;
  passNotes?: ReadonlyMap<string, string>;
  attempts: Attempts;
}) {
  return (
    <DataTable
      label={label}
      columns={STEP_COLUMNS}
      isEmpty={steps.length === 0}
      empty={EMPTY_STEPS}
    >
      {steps.map((step) => {
        const id =
          "timelineStepId" in step && typeof step.timelineStepId === "string"
            ? step.timelineStepId
            : step.stepId;
        const event = live.get(id);
        const { status, started, completed } = stepState(step, event, terminal);
        return (
          <DataRow key={step.id}>
            <DataCell>
              <StateBlock state={stepBlock(step, status)} />
            </DataCell>
            <DataCell>
              <StepName step={step} showUsage={showUsage} pass={notes?.get(step.id)} />
              <StepAttempts step={step} attempts={attempts} />
            </DataCell>
            <DataCell muted>{time(started)}</DataCell>
            <DataCell muted>{time(completed)}</DataCell>
            <DataCell>
              <RetryWait step={step} status={status} attempts={attempts} />
              <StepOutput step={step} status={status} />
              {event?.kind === "step_finished" &&
              typeof event.data["exitCode"] === "number" &&
              !isScriptStepOutput(step.output) ? (
                <span>Exit code {event.data["exitCode"]}</span>
              ) : null}
            </DataCell>
            <DataCell muted>
              <StepFailure step={step} />
            </DataCell>
          </DataRow>
        );
      })}
    </DataTable>
  );
}

/** "Attempt 2 of 3", and why and when each attempt before it failed. */
function StepAttempts({ step, attempts }: { step: Step; attempts: Attempts }) {
  const [open, setOpen] = useState(false);
  const before = attemptsBefore(step, attempts);
  if (before.length === 0) return null;
  const retry = attempts.retries.find(({ ordinal }) => ordinal === step.ordinal);
  const of = retry === undefined ? "" : ` of ${retry.max + 1}`;
  return (
    <>
      <span className="block text-xs text-muted-foreground">
        Attempt {step.attempt ?? 1}
        {of}
      </span>
      <Disclosure
        id={`attempts-${step.id}`}
        open={open}
        onOpenChange={setOpen}
        title="Earlier attempts"
      >
        {before.map((row) => (
          <span key={row.id} className="block text-xs">
            Attempt {row.attempt ?? 1}: {failureWords(row)}, {time(row.completedAt)}
          </span>
        ))}
      </Disclosure>
    </>
  );
}

/** Says how long a waiting attempt waits, and what it is waiting out. */
function RetryWait({ step, status, attempts }: { step: Step; status: string; attempts: Attempts }) {
  const attempt = step.attempt ?? 1;
  const retry = attempts.retries.find(({ ordinal }) => ordinal === step.ordinal);
  if (status !== "pending" || attempts.terminal || retry === undefined) return null;
  const failed = attemptsBefore(step, attempts).find((row) => (row.attempt ?? 1) === attempt - 1);
  if (failed === undefined) return null;
  return (
    <span className="block">
      Retrying {formatDuration(retryDelayMs(retry, attempt - 1))} after the failure:{" "}
      {failureWords(failed)}
    </span>
  );
}

function StepFailure({ step }: { step: Step }) {
  if (step.failureReason === null) return "-";
  return <RunFailure reason={step.failureReason} failure={step.failure} brief />;
}

function failureWords(step: Step) {
  return step.failure?.message ?? step.failureReason ?? "failed";
}

function stepBlock(step: RunDetail["steps"][number], status: string) {
  const waiting = status === "running" ? readWaitingStep(step.output) : undefined;
  return waiting === undefined ? runState(status) : waitStepState(waiting.wait);
}

/** What a wait step says about itself, or undefined for any other step. */
function waitOutput(step: RunDetail["steps"][number], status: string) {
  if (step.isAgent) return undefined;
  const waiting = readWaitingStep(step.output);
  if (waiting?.wait === "delay") {
    return status === "running" ? (
      <span>
        Waiting until <RelativeTime value={waiting.until} />
      </span>
    ) : (
      <span>The delay did not finish</span>
    );
  }
  if (waiting?.wait === "approval") {
    if (status === "timed_out") return <span>Nobody answered in time</span>;
    return <span>{status === "running" ? "Not answered yet" : "Not answered"}</span>;
  }
  if (waiting === undefined) return answeredOutput(step);
  return <CheckingOutput waiting={waiting} status={status} />;
}

function CheckingOutput({ waiting, status }: { waiting: WaitingChecks; status: string }) {
  const commit = waiting.sha?.slice(0, 7) ?? waiting.ref;
  let line = `CI on ${commit} was not read to the end`;
  if (status === "running") line = `Waiting for CI on ${commit}`;
  if (status === "timed_out") line = `CI did not finish in time on ${commit}`;
  return (
    <>
      <span className="block">{line}</span>
      <CheckRuns runs={waiting.runs} />
    </>
  );
}

const CHECKS_LINES: Record<GitHubChecksResult["conclusion"], string> = {
  success: "CI passed",
  failure: "CI failed",
  none: "No workflow ran",
};

function CheckRuns({ runs }: { runs?: readonly CheckRun[] | undefined }) {
  return runs?.map((run) => (
    <span key={run.url} className="block">
      <a className={OPEN_LINK} href={run.url} rel="noreferrer" target="_blank">
        {run.name}: {run.conclusion?.replaceAll("_", " ") ?? "running"}
      </a>
    </span>
  ));
}

function answeredOutput(step: RunDetail["steps"][number]) {
  const checks = readGitHubChecksResult(step.output);
  if (checks !== undefined) {
    return (
      <>
        <span className="block">
          {CHECKS_LINES[checks.conclusion]} on {checks.sha.slice(0, 7)}
        </span>
        <CheckRuns runs={checks.runs} />
      </>
    );
  }
  const answer = readApprovalAnswer(step.output);
  if (answer === undefined) return undefined;
  return (
    <span>
      {answer.decision === "approved" ? "Approved" : "Rejected"} by {answer.decided_by}
    </span>
  );
}

function StepName({
  step,
  showUsage,
  pass,
}: {
  step: Step;
  showUsage: boolean;
  pass: string | undefined;
}) {
  return (
    <>
      {step.ordinal + 1}. {step.stepId}
      {pass === undefined ? null : (
        <span className="block text-xs text-muted-foreground">{pass}</span>
      )}
      {step.openPath === undefined ? null : (
        <a className={OPEN_LINK} href={step.openPath}>
          Open in Paseo
        </a>
      )}
      {showUsage && step.usage ? (
        <span className="block text-xs text-muted-foreground">
          {formatCost(step.usage.costUsd)} · {formatTokens(step.usage)}
        </span>
      ) : null}
    </>
  );
}

function stepState(
  step: RunDetail["steps"][number],
  event: RunEvent | undefined,
  terminal: boolean,
) {
  const status = eventStepStatus(step.status, event);
  return {
    status: terminal && isInProgress(status) ? "not_run" : status,
    started: step.startedAt ?? (event?.kind === "step_started" ? event.at : null),
    completed: step.completedAt ?? (event?.kind === "step_finished" ? event.at : null),
  };
}

function eventStepStatus(status: string, event: RunEvent | undefined): string {
  if (event?.kind === "step_finished" && typeof event.data["status"] === "string")
    return event.data["status"];
  if (event?.kind === "step_started" && isInProgress(status)) return "running";
  return status;
}

function isInProgress(status: string): boolean {
  return status === "pending" || status === "running";
}

function StepOutput({ step, status }: { step: RunDetail["steps"][number]; status: string }) {
  const completion = step.isAgent ? step.completion : null;
  const waited = waitOutput(step, status);
  if (waited !== undefined) return waited;
  if (step.outputExpired || step.payloadSummary != null) return <ExpiredStepOutput step={step} />;
  if (!step.isAgent && isScriptStepOutput(step.output)) {
    return <ScriptStepOutput stepId={step.id} status={status} output={step.output} />;
  }
  const output = emptyOutput(step) ? null : unwrappedOutput(step.output, completion);
  return (
    <>
      {completion === null ? null : <span>Completion: {completion}</span>}
      {output === null ? "No output" : <PlainOutput id={step.id} value={output} />}
    </>
  );
}

/** A finished delay stores an empty object, which is nothing to show. */
function emptyOutput({ isAgent, output }: RunDetail["steps"][number]) {
  return !isAgent && typeof output === "object" && output !== null && !Object.keys(output).length;
}

export function unwrappedOutput(
  output: RunDetail["steps"][number]["output"],
  completion: RunDetail["steps"][number]["completion"],
) {
  if (
    completion === "inferred_from_turn_end" &&
    output !== null &&
    typeof output === "object" &&
    !Array.isArray(output)
  ) {
    return output["output"] ?? null;
  }
  return output;
}

function ExpiredStepOutput({ step }: { step: RunDetail["steps"][number] }) {
  const completion = step.completion;
  const summary = step.payloadSummary;
  return (
    <>
      {step.outputExpired ? <span>Output expired</span> : <span>No output</span>}
      {summary?.exitCode == null ? null : <span>Exit code {summary.exitCode}</span>}
      {summary?.truncated === true ? <span>Output was truncated</span> : null}
      {summary?.provider == null ? null : (
        <span>
          {summary.provider}
          {summary.model == null ? "" : ` / ${summary.model}`}
        </span>
      )}
      {completion === null ? null : <span>Completion: {completion}</span>}
    </>
  );
}

function PlainOutput({ id, value }: { id: string; value: unknown }) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const showMore = useCallback(() => setExpanded(true), []);
  const text = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
  const truncated = text.length > OUTPUT_LIMIT;
  return (
    <Disclosure
      id={`agent-output-${id}`}
      open={open}
      onOpenChange={setOpen}
      title="Output"
      {...(truncated ? { description: "Output limited to 65,536 characters." } : {})}
    >
      <CodeBlock label="Step output">
        {text === "" ? "(no output)" : text.slice(0, expanded ? OUTPUT_LIMIT : 4096)}
      </CodeBlock>
      {!expanded && text.length > 4096 ? (
        <button type="button" onClick={showMore}>
          Show more
        </button>
      ) : null}
    </Disclosure>
  );
}

function time(value: string | null) {
  return value === null ? "-" : <RelativeTime value={value} />;
}
