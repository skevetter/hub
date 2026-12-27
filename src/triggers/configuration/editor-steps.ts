import { parseDurationMs } from "../../config/compiler.js";

import { expressionPaths, parseExpression } from "../../workflows/expression.js";
import { MAX_REPEAT_PASSES, MIN_REPEAT_PASSES } from "../../config/repeat.js";
import { MAX_RETRY_DELAY_MS, MIN_RETRY_DELAY_MS } from "../../config/retry.js";

import { ContinuationSchema } from "../continuation.js";
import type { TriggerFieldErrors } from "./editor.js";
import {
  joinAgentId,
  parsePermissions,
  parseProviderOptions,
  refused,
  splitAgentId,
} from "./editor-text.js";
import {
  projectTools,
  toolErrors,
  type StepToolsFormValue,
  type ToolErrorField,
} from "./editor-tools.js";
import {
  BLANK_REQUEST_FIELDS,
  notifyErrors,
  projectRequestFields,
  requestErrors,
  type RequestStepField,
  type RequestStepFormValue,
} from "./editor-request.js";

import {
  DEFAULT_APPROVAL_MAX_RUNTIME,
  DEFAULT_CHECKS_MAX_RUNTIME,
  IDENTIFIER,
  isRequestStep,
  isNotifyStep,
  isScriptStep,
  isWaitStep,
  MAX_TRIGGER_STEPS,
  type TriggerAgentStep,
  type TriggerStep,
  type TriggerWaitStep,
} from "./schema.js";
import { SHORTHAND_STEP_ID, stepContinuation } from "./steps.js";

export type TriggerAction = "prompt" | "script" | "wait" | "request" | "notify";
export type TriggerWaitKind = "approval" | "delay" | "github_checks";

const DEFAULT_DELAY = "10m";

export const DEFAULT_AGENT_MAX_RUNTIME = "2h";
const DEFAULT_REPEAT_MAX = "3";

export type TriggerStepField =
  | "id"
  | "action"
  | "agent"
  | "mode"
  | "thinkingOptionId"
  | "providerOptions"
  | "continuationMode"
  | "continuationKey"
  | "maxRuntime"
  | "idleTimeout"
  | "completeOnTurnEnd"
  | "background"
  | "autoArchive"
  | "githubConnection"
  | "githubRepositories"
  | "githubPermissions"
  | "githubDuration"
  | "tools"
  | ToolErrorField
  | "prompt"
  | "script"
  | "waitKind"
  | "waitMessage"
  | "waitDelay"
  | "waitConnection"
  | "waitRepo"
  | "waitRef"
  | "waitWorkflows"
  | "waitPoll"
  | "runIf"
  | "repeatFrom"
  | "repeatWhile"
  | "repeatMax"
  | "repeatExhausted"
  | "retryMax"
  | "retryDelay"
  | "retryAny"
  | "outputSchema"
  | RequestStepField;

/** One step of the form: what it does, with the fields that action owns. */
export interface TriggerStepFormValue extends RequestStepFormValue {
  /** Where the step sits in the document it was read from. A step added in the form has none. */
  origin?: number;
  id: string;
  action: TriggerAction;
  agent: string;
  mode: string;
  thinkingOptionId: string;
  providerOptions: string;
  continuationMode: string;
  continuationKey: string;
  maxRuntime: string;
  idleTimeout: string;
  /** Count a finished agent turn as done when the agent never calls finish_execution. */
  completeOnTurnEnd: boolean;
  /** The agent is created hidden from Paseo's sidebar and notifications. */
  background: boolean;
  /** Paseo archives the agent once the run finishes. */
  autoArchive: boolean;
  githubConnection: string;
  githubRepositories: string;
  githubPermissions: string;
  githubDuration: string;
  /** Scoped Slack and Discord tools the agent may call. */
  tools: StepToolsFormValue;
  prompt: string;
  script: string;
  /** What a wait step waits for. */
  waitKind: TriggerWaitKind;
  /** What an approval asks. Empty asks with no message. */
  waitMessage: string;
  waitDelay: string;
  /** What a CI wait reads. */
  waitConnection: string;
  waitRepo: string;
  waitRef: string;
  /** Comma-separated. Empty waits for every workflow. */
  waitWorkflows: string;
  /** How often CI is read. Empty uses the default. */
  waitPoll: string;
  /** The `if` expression: the step is skipped when it is false. Empty runs the step always. */
  runIf: string;
  /** The first step of the range which runs again, ending at this one. Empty runs it once. */
  repeatFrom: string;
  /** The range runs again while this expression is true. */
  repeatWhile: string;
  /** The most passes through the range, as typed. */
  repeatMax: string;
  /** What happens when the last pass still wants another. */
  repeatExhausted: "fail" | "continue";
  /** Attempts after the first for an agent or a script step. Empty never tries again. */
  retryMax: string;
  /** The wait before the first of them, as typed. Empty uses the default. */
  retryDelay: string;
  /** Also tries again after the step's own failures, not only passing ones. */
  retryAny: boolean;
  /** The JSON schema of the output the agent must write, as text. Empty means none. */
  outputSchema: string;
  sharedFields?: TriggerStepField[];
}

export function newStepFormValue(
  overrides: Partial<TriggerStepFormValue> = {},
): TriggerStepFormValue {
  return {
    id: SHORTHAND_STEP_ID,
    action: "prompt",
    agent: "",
    mode: "",
    thinkingOptionId: "",
    providerOptions: "",
    continuationMode: "conversation",
    continuationKey: "",
    maxRuntime: DEFAULT_AGENT_MAX_RUNTIME,
    idleTimeout: "10m",
    completeOnTurnEnd: false,
    background: false,
    autoArchive: true,
    githubConnection: "",
    githubRepositories: "",
    githubPermissions: "",
    githubDuration: "",
    tools: {},
    prompt: "",
    script: "",
    waitKind: "approval",
    waitMessage: "",
    waitDelay: DEFAULT_DELAY,
    waitConnection: "",
    waitRepo: "",
    waitRef: "",
    waitWorkflows: "",
    waitPoll: "",
    runIf: "",
    repeatFrom: "",
    repeatWhile: "",
    repeatMax: DEFAULT_REPEAT_MAX,
    repeatExhausted: "fail",
    retryMax: "",
    retryDelay: "",
    retryAny: false,
    outputSchema: "",
    ...BLANK_REQUEST_FIELDS,
    ...overrides,
  };
}

/** Why a document whose steps the form cannot show is edited as YAML. */
export function yamlOnlySteps(steps: readonly TriggerStep[]): string {
  const workflows = steps.filter(isWaitStep).some((step) => !listable(step));
  return workflows ? "Workflow names with commas" : "Agent choices";
}

/** The form edits an agent, never a choice between agents. */
export function projectSteps(steps: readonly TriggerStep[]): TriggerStepFormValue[] | undefined {
  const projected: TriggerStepFormValue[] = [];
  for (const [origin, step] of steps.entries()) {
    const value = projectStep(step, origin);
    if (value === undefined) return undefined;
    projected.push(value);
  }
  return projected;
}

/** The form separates workflow names with commas, so a name holding one is edited as YAML. */
function listable(step: TriggerWaitStep): boolean {
  return (step.wait.github_checks?.workflows ?? []).every((name) => !name.includes(","));
}

function projectStep(step: TriggerStep, origin: number): TriggerStepFormValue | undefined {
  const common = { origin, id: step.id, runIf: step.if ?? "", ...projectRepeat(step.repeat) };
  if (isWaitStep(step)) return listable(step) ? projectWaitStep(step, common) : undefined;
  if (isRequestStep(step)) {
    return newStepFormValue({
      ...common,
      ...projectRetry(step.retry),
      ...projectRequestFields(step.request),
      ...projectGithub(step.github),
      action: "request",
      maxRuntime: step.max_runtime,
    });
  }
  if (isNotifyStep(step)) {
    return newStepFormValue({ ...common, action: "notify", notifyMessage: step.notify.message });
  }
  if (isScriptStep(step)) {
    return newStepFormValue({
      ...common,
      ...projectRetry(step.retry),
      action: "script",
      maxRuntime: step.max_runtime,
      script: step.script,
      ...projectGithub(step.github),
    });
  }
  if ("choices" in step.agent) return undefined;
  return projectAgentStep(step, {
    ...common,
    ...projectRetry(step.retry),
    agent: joinAgentId(step.agent.provider, step.agent.model),
  });
}

function projectRepeat(repeat: TriggerStep["repeat"]): Partial<TriggerStepFormValue> {
  if (repeat === undefined) return {};
  return {
    repeatFrom: repeat.from,
    repeatWhile: repeat.while,
    repeatMax: String(repeat.max),
    repeatExhausted: repeat.on_exhausted ?? "fail",
  };
}

function projectRetry(retry: TriggerAgentStep["retry"]): Partial<TriggerStepFormValue> {
  if (retry === undefined) return {};
  return {
    retryMax: String(retry.max),
    retryDelay: retry.delay ?? "",
    retryAny: retry.on === "any",
  };
}

function projectWaitStep(
  step: TriggerWaitStep,
  common: Partial<TriggerStepFormValue>,
): TriggerStepFormValue {
  const { approval, delay, github_checks: checks } = step.wait;
  const waitKind = authoredWaitKind(step);
  return newStepFormValue({
    ...common,
    action: "wait",
    waitKind,
    waitMessage: approval?.message ?? "",
    ...(delay === undefined ? {} : { waitDelay: delay }),
    ...projectChecks(checks),
    maxRuntime: step.max_runtime ?? WAIT_MAX_RUNTIMES[waitKind],
  });
}

function projectChecks(
  checks: TriggerWaitStep["wait"]["github_checks"],
): Partial<TriggerStepFormValue> {
  if (checks === undefined) return {};
  return {
    waitConnection: checks.connection,
    waitRepo: checks.repo,
    waitRef: checks.ref,
    waitWorkflows: checks.workflows?.join(", ") ?? "",
    waitPoll: checks.poll ?? "",
  };
}

function authoredWaitKind(step: TriggerWaitStep): TriggerWaitKind {
  if (step.wait.delay !== undefined) return "delay";
  return step.wait.github_checks === undefined ? "approval" : "github_checks";
}

function projectGithub(
  github: TriggerAgentStep["github"],
): Pick<
  TriggerStepFormValue,
  "githubConnection" | "githubRepositories" | "githubPermissions" | "githubDuration"
> {
  return {
    githubConnection: github?.connection ?? "",
    githubRepositories: github?.repositories?.join(", ") ?? "",
    githubPermissions:
      github?.permissions === undefined ? "" : JSON.stringify(github.permissions, null, 2),
    githubDuration: github?.duration ?? "",
  };
}

function projectAgentStep(
  step: TriggerAgentStep,
  common: Partial<TriggerStepFormValue>,
): TriggerStepFormValue {
  if ("choices" in step.agent) throw new Error("expected a single agent");
  const { agent } = step;
  const continuation = stepContinuation(step);
  return newStepFormValue({
    ...common,
    mode: agent.mode ?? "",
    thinkingOptionId: agent.thinkingOptionId ?? "",
    providerOptions: agent.options === undefined ? "" : JSON.stringify(agent.options, null, 2),
    continuationMode: continuation.mode,
    continuationKey: continuation.mode === "key" ? continuation.key : "",
    maxRuntime: step.max_runtime,
    idleTimeout: step.idle_timeout,
    completeOnTurnEnd: step.complete_on_turn_end === true,
    background: step.background,
    autoArchive: step.auto_archive,
    ...projectGithub(step.github),
    tools: projectTools(step.tools),
    prompt: step.prompt,
    outputSchema: step.output === undefined ? "" : JSON.stringify(step.output.schema, null, 2),
  });
}

/** A trigger form always holds at least one step. */
export function firstStep(value: { steps: readonly TriggerStepFormValue[] }): TriggerStepFormValue {
  const [first] = value.steps;
  if (first === undefined) throw new Error("A trigger form always has a step.");
  return first;
}

export function patchFirstStep<T extends { steps: TriggerStepFormValue[] }>(
  value: T,
  patch: Partial<TriggerStepFormValue>,
): T {
  return {
    ...value,
    steps: [{ ...firstStep(value), ...patch }, ...value.steps.slice(1)],
  };
}

export function hasScriptStep(value: { steps: readonly TriggerStepFormValue[] }): boolean {
  return value.steps.some((step) => step.action === "script");
}

export const WAIT_MAX_RUNTIMES: Record<TriggerWaitKind, string> = {
  approval: DEFAULT_APPROVAL_MAX_RUNTIME,
  // A delay has no limit of its own; this is what an approval would start with.
  delay: DEFAULT_APPROVAL_MAX_RUNTIME,
  github_checks: DEFAULT_CHECKS_MAX_RUNTIME,
};

/** A wait and a notification have nothing to try again, so they never write `retry`. */
export function retries({ action }: Pick<TriggerStepFormValue, "action">): boolean {
  return action !== "wait" && action !== "notify";
}

// -- Validation ---------------------------------------------------------------------------------

/** What is wrong with the steps, keyed `steps` or `steps.<position>.<field>`. */
export function stepFormErrors(steps: readonly TriggerStepFormValue[]): TriggerFieldErrors {
  const errors: Record<string, string> = {};
  if (steps.length === 0) errors["steps"] = "Add at least one step.";
  if (steps.length > MAX_TRIGGER_STEPS) {
    errors["steps"] = `A trigger can have at most ${String(MAX_TRIGGER_STEPS)} steps.`;
  }
  for (const index of steps.keys()) {
    for (const [field, message] of Object.entries(oneStepErrors(steps, index))) {
      errors[`steps.${String(index)}.${field}`] = message;
    }
  }
  return errors;
}

function oneStepErrors(
  steps: readonly TriggerStepFormValue[],
  index: number,
): Partial<Record<TriggerStepField, string>> {
  const step = steps[index];
  if (step === undefined) return {};
  const delay = step.action === "wait" && step.waitKind === "delay";
  return {
    ...idErrors(steps, index),
    ...(!delay && step.action !== "notify" && step.maxRuntime.trim().length === 0
      ? { maxRuntime: "Maximum runtime is required." }
      : {}),
    ...actionErrors(step),
    ...runIfErrors(steps, index),
    ...repeatErrors(steps, index),
    ...retryErrors(step),
    ...outputSchemaErrors(step),
  };
}

function actionErrors(step: TriggerStepFormValue): Partial<Record<TriggerStepField, string>> {
  if (step.action === "script") return scriptErrors(step);
  if (step.action === "prompt") return agentErrors(step);
  if (step.action === "request") return { ...requestErrors(step), ...githubErrors(step) };
  if (step.action === "notify") return notifyErrors(step);
  if (step.waitKind === "github_checks") return checksErrors(step);
  if (step.waitKind !== "delay" || step.waitDelay.trim().length > 0) return {};
  return { waitDelay: "Delay is required." };
}

function checksErrors(step: TriggerStepFormValue): Partial<Record<TriggerStepField, string>> {
  return {
    ...(step.waitConnection === "" ? { waitConnection: "GitHub connection is required." } : {}),
    ...(step.waitRepo.trim() === "" ? { waitRepo: "Repository is required." } : {}),
    ...(step.waitRef.trim() === "" ? { waitRef: "Commit or branch is required." } : {}),
  };
}

function idErrors(
  steps: readonly TriggerStepFormValue[],
  index: number,
): Partial<Record<TriggerStepField, string>> {
  const raw = steps[index]?.id ?? "";
  const id = raw.trim();
  if (id.length === 0) return { id: "Step ID is required." };
  if (id !== raw) return { id: "Step ID cannot start or end with a space." };
  if (!IDENTIFIER.test(id)) {
    return {
      id: "Use lowercase letters, digits, and hyphens, starting with a letter.",
    };
  }
  const earlier = steps.slice(0, index).some((step) => step.id.trim() === id);
  return earlier ? { id: "Another step already uses this ID." } : {};
}

/** A condition reads only steps that run before it. The form flags a stale reference, never edits it. */
function runIfErrors(
  steps: readonly TriggerStepFormValue[],
  index: number,
): Partial<Record<TriggerStepField, string>> {
  const condition = conditionText(steps[index]?.runIf ?? "");
  if (condition === undefined) return {};
  const error = refused(() => validateRunIfOrder(condition, steps.slice(0, index)));
  return error === undefined ? {} : { runIf: error };
}

function validateRunIfOrder(condition: string, earlier: readonly TriggerStepFormValue[]): void {
  const ids = new Set(earlier.map((step) => step.id));
  for (const path of expressionPaths(parseExpression(condition))) {
    if (path.namespace === "steps" && !ids.has(path.stepId)) {
      throw new Error(
        `Step "${path.stepId}" does not run before this step, so its outputs are not available.`,
      );
    }
  }
}

function retryErrors(step: TriggerStepFormValue): Partial<Record<TriggerStepField, string>> {
  const delay = step.retryDelay.trim();
  if (!retries(step) || step.retryMax === "" || delay === "") return {};
  let ms: number;
  try {
    ms = parseDurationMs(delay, "delay");
  } catch {
    return { retryDelay: "Enter a duration, such as 30s or 5m." };
  }
  if (ms >= MIN_RETRY_DELAY_MS && ms <= MAX_RETRY_DELAY_MS) return {};
  return { retryDelay: "The delay must be between 5s and 1h." };
}

function repeatErrors(
  steps: readonly TriggerStepFormValue[],
  index: number,
): Partial<Record<TriggerStepField, string>> {
  const step = steps[index];
  if (step === undefined || step.repeatFrom === "") return {};
  const errors: Partial<Record<TriggerStepField, string>> = {};
  const from = repeatRangeError(steps, index);
  if (from !== undefined) errors.repeatFrom = from;
  const passes = Number(step.repeatMax.trim());
  if (!Number.isInteger(passes) || passes < MIN_REPEAT_PASSES || passes > MAX_REPEAT_PASSES) {
    errors.repeatMax = `Passes must be a whole number from ${String(MIN_REPEAT_PASSES)} to ${String(MAX_REPEAT_PASSES)}.`;
  }
  const condition = conditionText(step.repeatWhile);
  if (condition === undefined) errors.repeatWhile = "Say when the steps run again.";
  else {
    const invalid = refused(() => parseExpression(condition));
    if (invalid !== undefined) errors.repeatWhile = invalid;
  }
  return errors;
}

/** A range starts at this step or an earlier one, and shares no step with another range. */
function repeatRangeError(
  steps: readonly TriggerStepFormValue[],
  index: number,
): string | undefined {
  const start = (position: number) => {
    const from = steps[position]?.repeatFrom ?? "";
    return from === "" ? -1 : steps.slice(0, position + 1).findIndex((step) => step.id === from);
  };
  const from = start(index);
  if (from < 0) {
    return `Step "${steps[index]?.repeatFrom ?? ""}" is not this step or one before it.`;
  }
  const overlaps = steps.slice(from, index).some((_, offset) => start(from + offset) >= 0);
  return overlaps ? "Another repeat already covers one of these steps." : undefined;
}

export function conditionText(text: string): string | undefined {
  return text.trim() === "" ? undefined : text;
}

export function parseOutputSchema(text: string): Record<string, unknown> | undefined {
  if (text.trim().length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Output schema must be valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Output schema must be a JSON object.");
  }
  return Object.fromEntries(Object.entries(parsed));
}

function outputSchemaErrors(step: TriggerStepFormValue): Partial<Record<TriggerStepField, string>> {
  if (step.action !== "prompt") return {};
  const error = refused(() => parseOutputSchema(step.outputSchema));
  return error === undefined ? {} : { outputSchema: error };
}

function scriptErrors(step: TriggerStepFormValue): Partial<Record<TriggerStepField, string>> {
  if (step.script.trim().length === 0) return { script: "Script is required." };
  if (step.script.includes("${{")) {
    return {
      script:
        "Script text is not templated. Read event data from the HUB_EVENT_JSON environment variable.",
    };
  }
  return githubErrors(step);
}

function githubErrors(step: TriggerStepFormValue): Partial<Record<TriggerStepField, string>> {
  if (step.githubConnection.trim().length === 0) return {};
  const permissions = refused(() => parsePermissions(step.githubPermissions));
  return permissions === undefined ? {} : { githubPermissions: permissions };
}

function agentErrors(step: TriggerStepFormValue): Partial<Record<TriggerStepField, string>> {
  const errors: Partial<Record<TriggerStepField, string>> = {};
  if (step.idleTimeout.trim().length === 0) errors.idleTimeout = "Idle timeout is required.";
  const agent = refused(() => splitAgentId(step.agent));
  if (agent !== undefined) errors.agent = agent;
  if (step.mode.trim().length === 0) errors.mode = "Execution mode is required.";
  const options = refused(() => parseProviderOptions(step.providerOptions));
  if (options !== undefined) errors.providerOptions = options;
  Object.assign(errors, githubErrors(step));
  if (refused(() => formContinuation(step)) !== undefined) {
    errors.continuationKey = "Enter a continuation key or expression.";
  }
  Object.assign(errors, toolErrors(step.tools));
  if (step.prompt.trim().length === 0) errors.prompt = "Instructions are required.";
  return errors;
}

export function formContinuation(
  step: Pick<TriggerStepFormValue, "continuationMode" | "continuationKey">,
) {
  return ContinuationSchema.parse(
    step.continuationMode === "key"
      ? { mode: "key", key: step.continuationKey }
      : { mode: step.continuationMode },
  );
}
