import type {
  AuthoredAgentStep,
  AuthoredStep,
  CompiledAgent,
  CompiledAgentStep,
  CompiledTrigger,
} from "../../config/compiler.js";
import { DEFAULT_RETRY_DELAY, retryDelayMs } from "../../config/retry.js";
import { canonicalJson } from "./canonical-json.js";
import type { TriggerDocumentIssue } from "./document.js";
import {
  HubConfigurationCompilationError,
  isAgentStep,
  MAX_DURATION_MS,
  parseDurationMs,
} from "../../config/compiler.js";
import {
  isAgentStep as isAuthoredAgentStep,
  isRequestStep as isAuthoredRequestStep,
  isNotifyStep as isAuthoredNotifyStep,
  isScriptStep as isAuthoredScriptStep,
  isWaitStep as isAuthoredWaitStep,
  stepMaxRuntime,
  type TriggerWaitStep,
  type TriggerAgentStep,
  type TriggerRequestStep,
  type TriggerNotifyStep,
  type TriggerScriptStep,
  type TriggerStep,
} from "./schema.js";
import {
  expressionPathsInTemplate,
  renderExpressionTemplate,
  type ExpressionContext,
} from "../../workflows/expression.js";
import { stepContinuation } from "./steps.js";

export function authoredSteps(steps: readonly TriggerStep[]): AuthoredStep[] {
  return steps.map((step) => {
    if (isAuthoredWaitStep(step)) return waitStep(step);
    if (isAuthoredRequestStep(step)) return requestStep(step);
    if (isAuthoredNotifyStep(step)) return notifyStep(step);
    return isAuthoredScriptStep(step) ? scriptStep(step) : agentStep(step);
  });
}

/** The delay a delay step is counted as in the run deadline, so it can finish inside it. */
const DELAY_SLACK_MS = 60_000;

function waitStep(step: TriggerWaitStep): AuthoredStep {
  return {
    id: step.id,
    wait: step.wait,
    max_runtime: stepMaxRuntime(step),
    ...(step.if === undefined ? {} : { if: step.if }),
    ...repeatOf(step),
  };
}

function requestStep(step: TriggerRequestStep): AuthoredStep {
  return {
    id: step.id,
    max_runtime: step.max_runtime,
    request: step.request,
    ...(step.github === undefined ? {} : { github: step.github }),
    ...(step.if === undefined ? {} : { if: step.if }),
    ...repeatOf(step),
    ...retryOf(step),
  };
}

function notifyStep(step: TriggerNotifyStep): AuthoredStep {
  return {
    id: step.id,
    notify: step.notify,
    ...(step.if === undefined ? {} : { if: step.if }),
    ...repeatOf(step),
  };
}

/**
 * The whole-run deadline when the document sets none: one step keeps its own, several get the sum of
 * theirs, up to the 24 hour limit every deadline has.
 */
export function defaultRunDeadline(steps: readonly TriggerStep[]): string {
  const [only] = steps;
  if (steps.length === 1 && only !== undefined && !isDelay(only) && retryPolicy(only) === undefined)
    return stepMaxRuntime(only);
  const passes = repeatPasses(steps);
  const total = steps.reduce(
    (sum, step, ordinal) => sum + attemptsRuntimeMs(step) * (passes[ordinal] ?? 1),
    0,
  );
  return `${String(Math.min(total, MAX_DURATION_MS))}ms`;
}

/** How often each step may run. A range which makes no sense counts once; the compiler refuses it. */
function repeatPasses(steps: readonly TriggerStep[]): number[] {
  const passes = steps.map(() => 1);
  for (const [to, step] of steps.entries()) {
    const from = steps.findIndex(({ id }) => id === step.repeat?.from);
    if (step.repeat !== undefined && from >= 0) passes.fill(step.repeat.max, from, to + 1);
  }
  return passes;
}

function repeatOf({ repeat }: TriggerStep) {
  return repeat === undefined ? {} : { repeat };
}

function retryPolicy(step: TriggerStep) {
  return "retry" in step ? step.retry : undefined;
}

function retryOf(step: TriggerStep) {
  const retry = retryPolicy(step);
  return retry === undefined ? {} : { retry };
}

/** The time one pass of a step may take: every attempt, and the waits between them. */
function attemptsRuntimeMs(step: TriggerStep): number {
  const runtime = stepRuntimeMs(step);
  const retry = retryPolicy(step);
  if (retry === undefined) return runtime;
  const delayMs = retryDelay(step.id, retry.delay ?? DEFAULT_RETRY_DELAY);
  let total = runtime;
  for (let attempt = 1; attempt <= retry.max; attempt += 1)
    total += runtime + retryDelayMs({ delayMs }, attempt);
  return total;
}

function retryDelay(stepId: string, delay: string): number {
  try {
    return parseDurationMs(delay, `step ${stepId} retry delay`);
  } catch (error) {
    throw new HubConfigurationCompilationError(
      ["triggers", "", "steps", stepId, "retry", "delay"],
      error instanceof Error ? error.message : "invalid retry delay",
      { cause: error },
    );
  }
}

function stepRuntimeMs(step: TriggerStep): number {
  try {
    const runtime = parseDurationMs(stepMaxRuntime(step), `step ${step.id} max_runtime`);
    return isDelay(step) ? runtime + DELAY_SLACK_MS : runtime;
  } catch (error) {
    throw new HubConfigurationCompilationError(
      ["triggers", "", "steps", step.id, ...(isDelay(step) ? ["wait", "delay"] : ["max_runtime"])],
      error instanceof Error ? error.message : "invalid max_runtime",
      { cause: error },
    );
  }
}

function isDelay(step: TriggerStep): boolean {
  return isAuthoredWaitStep(step) && step.wait.delay !== undefined;
}

/**
 * The authored place a compiler error belongs to. A steps document names the step; a run document
 * keeps the whole-document path it always had.
 */
export function authoredIssuePath(
  authored: { max_runtime?: string | undefined },
  { steps, shorthand }: { steps: readonly TriggerStep[]; shorthand: boolean },
  path: readonly (string | number)[],
): (string | number)[] {
  const [root, , section, key, ...rest] = path;
  if (root !== "triggers") return [];
  if (section === "max_runtime" && authored.max_runtime !== undefined) return ["max_runtime"];
  if (section === "concurrency" || section === "limits") {
    return key === undefined ? [section] : [section, key];
  }
  if (section !== "steps" || shorthand) return [];
  const index = steps.findIndex((step) => step.id === key);
  return index === -1 ? [] : ["steps", index, ...rest];
}

/** Steps that choose between agents list the same choices, which the schema enforces. */
export function sharedNamedAgents(
  steps: readonly TriggerStep[],
): Readonly<Record<string, CompiledAgent>> | undefined {
  for (const step of steps) {
    if (isAuthoredAgentStep(step) && "choices" in step.agent) return step.agent.choices;
  }
  return undefined;
}

/** Each agent step keeps the continuation its own document step declares. */
export function withStepContinuation(
  trigger: CompiledTrigger,
  steps: readonly TriggerStep[],
): CompiledTrigger {
  return {
    ...trigger,
    steps: trigger.steps.map((step, index) => {
      const authored = steps[index];
      if (authored === undefined || !isAgentStep(step) || !isAuthoredAgentStep(authored)) {
        return step;
      }
      return { ...step, continuation: stepContinuation(authored) };
    }),
  };
}

/** The automatic reply output goes on the last agent step, where the final answer is written. */
export function withAutomaticReply(trigger: CompiledTrigger): CompiledTrigger {
  const replyType = automaticReplyType(trigger.on);
  if (replyType === undefined) return trigger;
  const last = lastAgentIndex(trigger.steps);
  return {
    ...trigger,
    steps: trigger.steps.map((step, index) =>
      index !== last || !isAgentStep(step)
        ? step
        : {
            ...step,
            allowOutputs: step.allowOutputs.some(({ type }) => type === replyType)
              ? step.allowOutputs
              : [...step.allowOutputs, { type: replyType, required: false }],
          },
    ),
  };
}

/**
 * Agent steps that continue the same conversation share one session, and a session only accepts
 * steps with the same agent, env, github grant, MCP servers, background setting, output schema and allowed
 * outputs. Refuse that at save time instead of failing the second step when it dispatches. Each
 * event is checked on its own, after the reply output a chat event adds to its last agent step is
 * applied. A key that reads inputs or event data is only known when the step dispatches and is
 * checked there.
 */
export function continuationIssues(triggers: readonly CompiledTrigger[]): TriggerDocumentIssue[] {
  return triggers.flatMap(eventContinuationIssues);
}

function eventContinuationIssues(trigger: CompiledTrigger): TriggerDocumentIssue[] {
  const issues: TriggerDocumentIssue[] = [];
  const firstWith = new Map<string, { id: string; step: CompiledAgentStep }>();
  for (const [index, step] of trigger.steps.entries()) {
    const key = isAgentStep(step) ? sharedSessionKey(trigger, step) : undefined;
    if (!isAgentStep(step) || key === undefined) continue;
    const first = firstWith.get(key);
    if (first === undefined) {
      firstWith.set(key, { id: step.id, step });
      continue;
    }
    const differing = sessionDifferences(first.step, step);
    if (differing.length > 0) {
      issues.push({
        path: ["steps", index, "continuation"],
        message: `Step "${step.id}" continues the same conversation as step "${first.id}" but differs in ${differing.join(", ")}. A conversation only continues across steps that match in those. Give one of them continuation: new, or a different key.`,
      });
    }
  }
  return issues;
}

const EMPTY_CONTEXT: ExpressionContext = {
  prompt: "",
  context: null,
  inputs: {},
  steps: {},
  values: {},
};

/** A key that reads nothing from the event is the same text whether or not it is templated. */
function staticKey(key: string): string {
  try {
    if (expressionPathsInTemplate(key).length === 0) {
      return renderExpressionTemplate(key, EMPTY_CONTEXT);
    }
  } catch {
    // Dispatch reports a key that cannot be rendered.
  }
  return key;
}

function sharedSessionKey(trigger: CompiledTrigger, step: CompiledAgentStep): string | undefined {
  const { continuation } = step;
  if (continuation === undefined || continuation.mode === "new") return undefined;
  if (continuation.mode === "key") return `key:${staticKey(continuation.key)}`;
  // Without a conversation to continue, conversation mode starts a new agent.
  return automaticReplyType(trigger.on) === undefined ? undefined : "conversation";
}

function sessionDifferences(left: CompiledAgentStep, right: CompiledAgentStep): string[] {
  const outputs = (step: CompiledAgentStep) =>
    [...step.allowOutputs].sort((a, b) => a.type.localeCompare(b.type));
  const fields: [string, unknown, unknown][] = [
    ["agent", left.agent, right.agent],
    ["env", left.env ?? {}, right.env ?? {}],
    ["github", left.github ?? null, right.github ?? null],
    ["mcp_servers", left.mcpServers ?? {}, right.mcpServers ?? {}],
    ["tools", left.tools ?? {}, right.tools ?? {}],
    ["background", left.background, right.background],
    ["output schema", left.output, right.output],
    ["allowed outputs", outputs(left), outputs(right)],
  ];
  return fields
    .filter(([, before, after]) => canonicalJson(before) !== canonicalJson(after))
    .map(([name]) => name);
}

function lastAgentIndex(steps: CompiledTrigger["steps"]): number {
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index];
    if (step !== undefined && isAgentStep(step)) return index;
  }
  return -1;
}

function scriptStep(step: TriggerScriptStep): AuthoredStep {
  return {
    id: step.id,
    environment: "target",
    max_runtime: step.max_runtime,
    script: step.script,
    ...(step.github === undefined ? {} : { github: step.github }),
    ...(step.if === undefined ? {} : { if: step.if }),
    ...repeatOf(step),
    ...retryOf(step),
  };
}

function stepGrants({ github, mcp_servers, tools }: TriggerAgentStep) {
  return {
    ...(github === undefined ? {} : { github }),
    ...(mcp_servers === undefined ? {} : { mcp_servers }),
    ...(tools === undefined ? {} : { tools }),
  };
}

function agentStep(step: TriggerAgentStep): AuthoredAgentStep {
  const allowOutputs = authoredOutputGrants(step.outputs);
  return {
    id: step.id,
    environment: "target",
    max_runtime: step.max_runtime,
    idle_timeout: step.idle_timeout,
    ...(step.startup_timeout === undefined ? {} : { startup_timeout: step.startup_timeout }),
    agent: "choices" in step.agent ? step.agent.select : step.agent,
    ...(step.title === undefined ? {} : { title: step.title }),
    prompt: [{ text: step.prompt }],
    ...(step.env === undefined ? {} : { env: step.env }),
    ...stepGrants(step),
    ...(step.if === undefined ? {} : { if: step.if }),
    ...repeatOf(step),
    ...retryOf(step),
    ...(step.output === undefined ? {} : { output: step.output }),
    ...(allowOutputs.length === 0 ? {} : { allow_outputs: allowOutputs }),
    auto_archive: step.auto_archive,
    background: step.background,
    ...(step.complete_on_turn_end === true ? { complete_on_turn_end: true } : {}),
  };
}

function authoredOutputGrants(
  outputs: TriggerAgentStep["outputs"],
): NonNullable<AuthoredAgentStep["allow_outputs"]> {
  const allowOutputs: NonNullable<AuthoredAgentStep["allow_outputs"]> = [];
  for (const [type, output] of Object.entries(outputs ?? {})) {
    const grant: NonNullable<AuthoredAgentStep["allow_outputs"]>[number] = { type };
    if (output.max !== undefined) grant.max = output.max;
    if (output.required !== undefined) grant.required = output.required;
    allowOutputs.push(grant);
  }
  return allowOutputs;
}

function automaticReplyType(event: string): string | undefined {
  // A notification has no installation to reply through.
  if (event === "github.notification") return undefined;
  const provider = event.split(".", 1)[0];
  return provider === "slack" ||
    provider === "discord" ||
    provider === "linear" ||
    provider === "github"
    ? `${provider}.reply`
    : undefined;
}
