import { modelCallTextReason } from "../daemons/model-call.js";
import { readScriptStepResult } from "../workflows/script-output.js";
import {
  readApprovalAnswer,
  readGitHubChecksResult,
  readWaitingStep,
} from "../workflows/wait-output.js";
import { CONDITION_FALSE_MESSAGE, CONDITION_FALSE_REASON, failurePhrase } from "./failures.js";
import { modelCallExplanation, modelCallSentence } from "./model-call-failure.js";
import type { TimelineData, TimelineKind } from "./store.js";

/*
 * What a member who cannot manage triggers sees of a run. Script output and failure text can
 * repeat the authored script, prompt or environment, so they are replaced by values that carry no
 * authored text. An agent's output and the event a run started from are the run's result and stay.
 */

const STEP_STATUSES = ["running", "succeeded", "failed", "timed_out"] as const;
type StepStatus = (typeof STEP_STATUSES)[number];

function stepStatus(value: unknown): StepStatus | undefined {
  return STEP_STATUSES.find((status) => status === value);
}

/** One of a fixed set of sentences for the failure, never the stored text. */
export function memberFailureText(reason: string | null, status?: unknown): string | null {
  if (reason === null) return null;
  // A skipped step did not fail, and the sentence carries nothing authored.
  if (reason === CONDITION_FALSE_REASON) return CONDITION_FALSE_MESSAGE;
  return modelCallExplanation(reason)?.message ?? failurePhrase(reason, stepStatus(status)).phrase;
}

/**
 * What a member sees of a step with no agent. A wait keeps its message and answer: a member who
 * started the run is asked to approve it. Otherwise a script keeps its exit code only.
 */
export function memberStepOutput(output: unknown) {
  return (
    readWaitingStep(output) ??
    readApprovalAnswer(output) ??
    readGitHubChecksResult(output) ??
    memberScriptOutput(output)
  );
}

/** The exit code of a finished script and nothing it printed. Null for anything else. */
function memberScriptOutput(output: unknown) {
  const result = readScriptStepResult(output);
  if (result === undefined) return null;
  return {
    exit_code: result.exit_code,
    output_tail: "",
    truncated: false,
    output_hidden: true,
  };
}

export function visibleTimelineData(
  kind: TimelineKind,
  data: TimelineData,
  forMember: boolean,
): TimelineData {
  if (kind === "turn_failed" && typeof data["error"] === "string") {
    const sentence = modelCallSentence(modelCallTextReason(data["error"]));
    if (sentence !== undefined) return { ...data, error: sentence };
  }
  return forMember ? memberTimelineData(kind, data) : data;
}

const AGENT_FAILED = failurePhrase("agent_execution_failed").phrase;
const TURN_CANCELED = "the turn was canceled";

/** A timeline event's data with every free-text failure replaced. */
export function memberTimelineData(kind: TimelineKind, data: TimelineData): TimelineData {
  if (
    (kind === "step_finished" || kind === "run_finished") &&
    typeof data["failure"] === "string"
  ) {
    return {
      ...data,
      failure: memberFailureText(data["failure"], data["status"]),
    };
  }
  if (kind === "turn_failed" && typeof data["error"] === "string") {
    return { ...data, error: AGENT_FAILED };
  }
  if (kind === "turn_canceled" && typeof data["reason"] === "string") {
    return { ...data, reason: TURN_CANCELED };
  }
  return data;
}
