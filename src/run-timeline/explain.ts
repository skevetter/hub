import { isOfflineReason } from "../daemons/offline-mark.js";
import { modelCallExplanation } from "./model-call-failure.js";
import { CONDITION_FALSE_MESSAGE, CONDITION_FALSE_REASON } from "./failures.js";
import { formatDuration } from "../components/app/duration-format.js";
import type { CompiledAgentSelection } from "../config/compiler.js";
import type { CompiledRetry } from "../config/retry.js";
import { PERMISSION_REQUIRED_PREFIX } from "../daemons/permission-wait.js";
import { RUN_COST_LIMIT_REASON } from "../limits/gate.js";
import { readScriptStepResult } from "../workflows/script-output.js";
import { TERMINAL_ENDED_MESSAGE } from "../daemons/terminals/script.js";
import {
  APPROVAL_REJECTED_REASON,
  CHECKS_UNAVAILABLE_REASON,
  readApprovalAnswer,
} from "../workflows/wait-output.js";
import { REPEAT_EXHAUSTED_REASON } from "../workflows/repeat.js";

/*
 * What a stored failure reason means to the person who has to act on it. The reason itself is kept
 * beside the words, for searching, and is what the API returns.
 */

export interface FailureExplanation {
  message: string;
  /** What to do about it, when there is something to do. */
  next?: string;
}

/** The parts of a compiled step and trigger which the words are made from. */
interface ExplainedStep {
  id: string;
  maxRuntimeMs: number;
  idleTimeoutMs?: number | undefined;
  retry?: CompiledRetry | undefined;
  agent?: CompiledAgentSelection | undefined;
}

export interface ExplainedTrigger {
  maxRuntimeMs: number;
  limits?: { runCostUsd?: number | undefined } | undefined;
  steps: readonly ExplainedStep[];
}

export interface FailureContext {
  trigger?: ExplainedTrigger | undefined;
  /** The step which gave the reason, when one did. */
  step?: ExplainedStep | undefined;
  stepId?: string | undefined;
  output?: unknown;
  /** The passes a repeated range took. */
  passes?: number | undefined;
}

type Explain = (reason: string, context: FailureContext) => FailureExplanation | undefined;

const LINE_LIMIT = 200;
/** Lines a command prints to say why it failed. Git prints hints after them. */
const CAUSE_LINE = /^(error:|fatal:|! \[rejected\])/u;
const EXIT_REASON = /^script exited [0-9]+$/u;
/** Hub's own templates say why they stop on a line of its own, and may list things under it. */
const TEMPLATE_LINE = /^(refused|waiting): /u;
const BARE_URL = /^https?:\/\/\S+$/u;
/** Git's words for a push which lost to commits already on the remote. */
const BEHIND_REMOTE = /\(fetch first\)|\(non-fast-forward\)/u;
const REQUEST_ANSWER = /^request returned HTTP ([1-5][0-9]{2})$/u;
const CONNECTION_GONE = /connection capability is unavailable: (\S+)$/u;

function named(context: FailureContext): string {
  return context.stepId === undefined ? "the step" : `step “${context.stepId}”`;
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** " of 30m" when the limit is known, so that the sentence also reads without it. */
function limit(ms: number | undefined): string {
  // A limit is written in round units, so "45m" rather than "45m 0s".
  return ms === undefined ? "" : ` of ${formatDuration(ms).replace(/( 0[ms])+$/u, "")}`;
}

function idleTimeout(_: string, context: FailureContext): FailureExplanation {
  const idle = context.step?.idleTimeoutMs;
  return {
    message: `The agent on ${named(context)} was quiet for longer than its idle limit${limit(idle)}.`,
    next: "Raise idle_timeout on the step if the work has long quiet stretches.",
  };
}

function stepTimeout(_: string, context: FailureContext): FailureExplanation {
  return {
    message: `${sentence(named(context))} reached its time limit${limit(context.step?.maxRuntimeMs)}.`,
    next: "Raise max_runtime on the step.",
  };
}

function runTimeout(_: string, context: FailureContext): FailureExplanation {
  return {
    message: `The run reached its time limit${limit(context.trigger?.maxRuntimeMs)}.`,
    next: "Raise max_runtime at the top of the trigger.",
  };
}

function daemonOffline(reason: string): FailureExplanation {
  return { message: `${sentence(reason)}.`, next: "Reconnect the daemon, then Run again." };
}

function costLimit(_: string, context: FailureContext): FailureExplanation {
  const usd = context.trigger?.limits?.runCostUsd;
  const amount = usd === undefined ? "" : ` of $${usd.toFixed(2)}`;
  return {
    message: `The run reached its cost limit${amount}.`,
    next: "Raise run_cost_usd under limits in the trigger.",
  };
}

function exhausted(_: string, { passes }: FailureContext): FailureExplanation {
  const after = passes === undefined ? "after every pass" : `after ${passes} passes`;
  return {
    message: `Still failing ${after}.`,
    next: "Read the last pass under Steps. To allow more passes, raise max under repeat.",
  };
}

function rejected(_: string, context: FailureContext): FailureExplanation {
  const answer = readApprovalAnswer(context.output);
  return {
    message: `${answer?.decided_by ?? "Someone"} rejected the approval on ${named(context)}.`,
    next: "Run it again to ask again.",
  };
}

function interrupted(_: string, context: FailureContext): FailureExplanation {
  const retry = context.step?.retry;
  return {
    message:
      "The agent was interrupted before it finished: its process closed or reported an error. " +
      "A restart of the daemon or its host can cause this.",
    next:
      retry?.on === "any"
        ? "The step's retry setting already covers this. Run it again."
        : "Run it again. To retry it automatically, set retry on the step with on: any.",
  };
}

/** The provider a step's agent runs on, without the model. */
function providerOf(step: ExplainedStep | undefined): string | undefined {
  const agent = step?.agent;
  return agent !== undefined && "provider" in agent ? agent.provider.split("/")[0] : undefined;
}

function howToAllow(asked: string, context: FailureContext): string {
  const where = `on ${named(context)}`;
  const provider = providerOf(context.step);
  if (provider === "codex") {
    return `To allow it, set approval_policy to never under Execution mode ${where}.`;
  }
  if (provider !== "claude") {
    return `To allow it, choose a mode or provider options ${where} which permit it.`;
  }
  if (asked === "Bash") {
    return `To allow it, press Limit to the checkout under Execution mode ${where}. That allows commands inside a sandbox.`;
  }
  return `To allow it, add ${asked} to allowedTools in the provider options ${where}.`;
}

function permission(reason: string, context: FailureContext): FailureExplanation {
  const asked = reason.slice(PERMISSION_REQUIRED_PREFIX.length).replace(/^: /u, "") || "a tool";
  return {
    message: `The agent asked to use ${asked}, and nobody answered.`,
    next: howToAllow(asked, context),
  };
}

/** The line of a script's output which says why it failed, or else its last one. */
export function causeLine(tail: string): string | undefined {
  const lines = tail
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const said = lines.findLastIndex((line) => TEMPLATE_LINE.test(line));
  // Only addresses may follow it; anything else printed later is the newer news.
  if (said !== -1 && lines.slice(said + 1).every((line) => BARE_URL.test(line))) {
    return lines.slice(said).join(" ").replace(TEMPLATE_LINE, "");
  }
  const cause = lines.findLast((line) => CAUSE_LINE.test(line));
  if (cause !== undefined) return cause;
  // An address on its own says nothing without the line it came under.
  const words = lines.findLastIndex((line) => !BARE_URL.test(line));
  return words === -1 ? lines.at(-1) : lines.slice(words).join(" ");
}

function pushAdvice(tail: string): string | undefined {
  if (!tail.includes("failed to push some refs")) return undefined;
  return BEHIND_REMOTE.test(tail)
    ? "The branch on the remote has commits this one lacks. Bring the checkout up to date, or remove the old branch, then run it again."
    : "Hub cannot tell why the remote refused it. Read what it said in the step's output under Steps.";
}

function scriptExit(reason: string, context: FailureContext): FailureExplanation | undefined {
  if (!EXIT_REASON.test(reason)) return undefined;
  const tail = readScriptStepResult(context.output)?.output_tail ?? "";
  const line = causeLine(tail);
  if (line === undefined) return undefined;
  const message = line.length > LINE_LIMIT ? `${line.slice(0, LINE_LIMIT)}…` : line;
  const next = pushAdvice(tail);
  return next === undefined ? { message } : { message, next };
}

function requestAdvice(status: number, context: FailureContext): string {
  if (status === 401 || status === 403) return "Check the key or token the step sends.";
  if (status === 404) return "Check the step's URL, and that what it names still exists.";
  if (status === 408 || status === 429 || status >= 500) {
    return context.step?.retry === undefined
      ? "The service may recover. Run it again, or set retry on the step."
      : "The step's retry setting did not get past it. Run it again once the service recovers.";
  }
  return "Check what the step sends against what the service expects.";
}

function requestAnswer(reason: string, context: FailureContext): FailureExplanation | undefined {
  const status = REQUEST_ANSWER.exec(reason)?.[1];
  if (status === undefined) return undefined;
  return {
    message: `The service answered ${named(context)} with HTTP ${status}.`,
    next: requestAdvice(Number(status), context),
  };
}

function checksUnavailable(reason: string): FailureExplanation {
  const detail = reason.slice(CHECKS_UNAVAILABLE_REASON.length).replace(/^: /u, "");
  const connection = CONNECTION_GONE.exec(detail)?.[1];
  const message = `The CI checks could not be read${detail === "" ? "" : `: ${detail}`}.`;
  return connection === undefined
    ? { message }
    : { message, next: `Check the connection “${connection}” under Connections.` };
}

function unrecorded(): FailureExplanation {
  return {
    message: "Hub hit an error of its own, and the run does not record what it was.",
    next: "Run it again. The Hub's server log may say more.",
  };
}

function noEventContext(): FailureExplanation {
  return {
    message: "Hub could not build the event's details for this kind of trigger.",
    next: "Nothing in the trigger causes this. Run it again; if it fails the same way, Hub itself needs a fix.",
  };
}

function terminalEnded(_: string, context: FailureContext): FailureExplanation {
  return {
    message: `The terminal running ${named(context)} closed before the script reported how it ended. The cause was not recorded.`,
    next: "Check what the script had already changed before running it again.",
  };
}

function skipped(): FailureExplanation {
  return { message: CONDITION_FALSE_MESSAGE };
}

const WHOLE: Readonly<Record<string, Explain>> = {
  step_idle_timeout: idleTimeout,
  step_hard_timeout: stepTimeout,
  whole_run_timeout: runTimeout,
  workflow_timed_out: runTimeout,
  agent_interrupted: interrupted,
  [RUN_COST_LIMIT_REASON]: costLimit,
  [REPEAT_EXHAUSTED_REASON]: exhausted,
  [APPROVAL_REJECTED_REASON]: rejected,
  [TERMINAL_ENDED_MESSAGE]: terminalEnded,
  internal: unrecorded,
  trigger_context_materializer_unavailable: noEventContext,
  [CONDITION_FALSE_REASON]: skipped,
};

const PREFIXED: readonly (readonly [string, Explain])[] = [
  [PERMISSION_REQUIRED_PREFIX, permission],
  ["script timed out", stepTimeout],
  ["request timed out", stepTimeout],
  [CHECKS_UNAVAILABLE_REASON, checksUnavailable],
];

/** Undefined for a reason which already says what happened, or which Hub has no words for. */
export function explainFailure(
  reason: string,
  context: FailureContext,
): FailureExplanation | undefined {
  const whole = Object.hasOwn(WHOLE, reason) ? WHOLE[reason] : undefined;
  const explain = whole ?? PREFIXED.find(([prefix]) => reason.startsWith(prefix))?.[1];
  if (explain !== undefined) return explain(reason, context);
  if (isOfflineReason(reason)) return daemonOffline(reason);
  return (
    modelCallExplanation(reason) ?? requestAnswer(reason, context) ?? scriptExit(reason, context)
  );
}
