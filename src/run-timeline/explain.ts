import { formatDuration } from "../components/app/duration-format.js";
import type { CompiledAgentSelection } from "../config/compiler.js";
import type { CompiledRetry } from "../config/retry.js";
import { PERMISSION_REQUIRED_PREFIX } from "../daemons/permission-wait.js";
import { RUN_COST_LIMIT_REASON } from "../limits/gate.js";
import { readScriptStepResult } from "../workflows/script-output.js";
import { APPROVAL_REJECTED_REASON, readApprovalAnswer } from "../workflows/wait-output.js";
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

function named(context: FailureContext): string {
  return context.stepId === undefined ? "the step" : `step “${context.stepId}”`;
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** ", 30 minutes" when the limit is known, so that the sentence also reads without it. */
function limit(ms: number | undefined): string {
  return ms === undefined ? "" : ` of ${formatDuration(ms)}`;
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
  const last = lines.at(-1);
  // Hub's own templates print "refused: <why>" before they exit.
  if (last?.startsWith("refused: ") === true) return last.slice("refused: ".length);
  return lines.findLast((line) => CAUSE_LINE.test(line)) ?? last;
}

function scriptExit(reason: string, context: FailureContext): FailureExplanation | undefined {
  if (!EXIT_REASON.test(reason)) return undefined;
  const line = causeLine(readScriptStepResult(context.output)?.output_tail ?? "");
  if (line === undefined) return undefined;
  return { message: line.length > LINE_LIMIT ? `${line.slice(0, LINE_LIMIT)}…` : line };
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
};

const PREFIXED: readonly (readonly [string, Explain])[] = [
  [PERMISSION_REQUIRED_PREFIX, permission],
  ["script timed out", stepTimeout],
  ["request timed out", stepTimeout],
];

/** Undefined for a reason which already says what happened, or which Hub has no words for. */
export function explainFailure(
  reason: string,
  context: FailureContext,
): FailureExplanation | undefined {
  const whole = Object.hasOwn(WHOLE, reason) ? WHOLE[reason] : undefined;
  const explain =
    whole ?? PREFIXED.find(([prefix]) => reason.startsWith(prefix))?.[1] ?? scriptExit;
  return explain(reason, context);
}
