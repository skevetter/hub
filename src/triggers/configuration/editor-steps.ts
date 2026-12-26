import { parseDurationMs } from "../../config/compiler.js";
import { isMap, isSeq, parseDocument, type Document, type YAMLMap } from "yaml";
import { expressionPaths, parseExpression } from "../../workflows/expression.js";
import { MAX_REPEAT_PASSES, MIN_REPEAT_PASSES } from "../../config/repeat.js";
import { MAX_RETRY_DELAY_MS, MIN_RETRY_DELAY_MS } from "../../config/retry.js";
import { DEFAULT_REQUEST_MAX_RUNTIME } from "../../config/request-step.js";
import { ContinuationSchema } from "../continuation.js";
import type { TriggerFieldErrors } from "./editor.js";
import {
  blankToUndefined,
  commaSeparated,
  joinAgentId,
  parsePermissions,
  parseProviderOptions,
  refused,
  splitAgentId,
} from "./editor-text.js";
import {
  patchTools,
  projectTools,
  toolErrors,
  toolsDocument,
  type StepToolsFormValue,
  type ToolErrorField,
} from "./editor-tools.js";
import {
  BLANK_REQUEST_FIELDS,
  notifyErrors,
  patchNotify,
  patchRequest,
  projectRequestFields,
  requestDocument,
  requestErrors,
  type RequestStepField,
  type RequestStepFormValue,
} from "./editor-request.js";
import {
  BROKEN_YAML_ALIAS,
  deleteIfPresent,
  requireWritableYaml,
  setIfChanged,
  setOptional,
  sharedYamlPath,
  yamlAliases,
  yamlAliasTargetsChanged,
  type YamlPath,
} from "./editor-yaml.js";
import {
  DEFAULT_APPROVAL_MAX_RUNTIME,
  DEFAULT_CHECKS_MAX_RUNTIME,
  DEFAULT_SCRIPT_MAX_RUNTIME,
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

const DEFAULT_AGENT_MAX_RUNTIME = "2h";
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

/** One step with the plain id and no condition or output schema is the `run` shorthand. */
export function isShorthandSteps(steps: readonly TriggerStepFormValue[]): boolean {
  return staysShorthand(undefined, steps);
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

// -- Editing the list ---------------------------------------------------------------------------

export interface StepOrderMetadata {
  stepOrderSource?: { yaml: string; steps: readonly TriggerStepFormValue[] };
}

interface StepListValue extends StepOrderMetadata {
  steps: TriggerStepFormValue[];
}

function nextStepId(steps: readonly TriggerStepFormValue[]): string {
  const taken = new Set(steps.map((step) => step.id));
  for (let number = steps.length + 1; ; number++) {
    const id = `step-${String(number)}`;
    if (!taken.has(id)) return id;
  }
}

/** Appends a step. A step in a list starts a new agent, so it continues nothing by default. */
export function addStep<T extends { steps: TriggerStepFormValue[] }>(
  value: T,
  action: TriggerAction = "prompt",
): T {
  if (value.steps.length >= MAX_TRIGGER_STEPS) return value;
  const step = newStepFormValue({
    id: nextStepId(value.steps),
    continuationMode: "new",
    ...(action === "prompt"
      ? {}
      : {
          action,
          maxRuntime: defaultMaxRuntime({ action, waitKind: "approval" }),
        }),
  });
  return { ...value, steps: [...value.steps, step] };
}

/** A trigger always has a step, so the last one cannot be removed. */
export function removeStep<T extends { steps: TriggerStepFormValue[] }>(
  value: T,
  index: number,
): T {
  return changeStepList(value, { kind: "remove", index });
}

export function moveStep<T extends { steps: TriggerStepFormValue[] }>(
  value: T,
  from: number,
  to: number,
): T {
  return changeStepList(value, { kind: "move", from, to });
}

function changeStepList<T extends StepListValue>(value: T, change: StepListChange): T {
  const steps = proposedStepOrder(value.steps, change);
  if (steps === undefined || stepOrderError(value, steps) !== undefined) return value;
  return { ...value, steps };
}

export function stepListEditError(
  value: StepListValue,
  change: StepListChange,
): string | undefined {
  const steps = proposedStepOrder(value.steps, change);
  return steps === undefined ? undefined : stepOrderError(value, steps);
}

export function stepOrderError(
  previous: StepOrderMetadata,
  next: readonly TriggerStepFormValue[],
): string | undefined {
  const source = previous.stepOrderSource;
  if (source === undefined) return undefined;
  const document = parseDocument(source.yaml, { compat: ["timestamp"] });
  // New rows have no anchors and may still be incomplete.
  return refused(() =>
    patchStepLayout(document, source.steps, next, () => document.createNode({})),
  );
}

function proposedStepOrder(
  previous: readonly TriggerStepFormValue[],
  change: StepListChange,
): TriggerStepFormValue[] | undefined {
  if (change.kind === "remove") {
    if (previous.length <= 1 || previous[change.index] === undefined) return undefined;
    return previous.filter((_, position) => position !== change.index);
  }
  const { from, to } = change;
  const moved = previous[from];
  if (moved === undefined || from === to || to < 0 || to >= previous.length) return undefined;
  const steps = previous.filter((_, position) => position !== from);
  steps.splice(to, 0, moved);
  return steps;
}

const WAIT_MAX_RUNTIMES: Record<TriggerWaitKind, string> = {
  approval: DEFAULT_APPROVAL_MAX_RUNTIME,
  // A delay has no limit of its own; this is what an approval would start with.
  delay: DEFAULT_APPROVAL_MAX_RUNTIME,
  github_checks: DEFAULT_CHECKS_MAX_RUNTIME,
};

function defaultMaxRuntime({
  action,
  waitKind,
}: Pick<TriggerStepFormValue, "action" | "waitKind">): string {
  if (action === "wait") return WAIT_MAX_RUNTIMES[waitKind];
  if (action === "request") return DEFAULT_REQUEST_MAX_RUNTIME;
  return action === "script" ? DEFAULT_SCRIPT_MAX_RUNTIME : DEFAULT_AGENT_MAX_RUNTIME;
}

/** Changing what a wait waits for moves an untouched run limit to the new kind's default. */
export function changeWaitKind<T extends { steps: TriggerStepFormValue[] }>(
  value: T,
  index: number,
  waitKind: TriggerWaitKind,
): T {
  const step = value.steps[index];
  if (step === undefined || step.waitKind === waitKind) return value;
  const maxRuntime =
    step.maxRuntime === WAIT_MAX_RUNTIMES[step.waitKind]
      ? WAIT_MAX_RUNTIMES[waitKind]
      : step.maxRuntime;
  const changed = { ...step, waitKind, maxRuntime };
  return {
    ...value,
    steps: value.steps.map((candidate, position) => (position === index ? changed : candidate)),
  };
}

/**
 * Changing what a step does keeps what the actions share and resets what the other action's
 * defaults would get wrong: the run limit and an open audience a script may not have. Values only
 * another action uses stay in the form, the output schema included. A step ignores them when it is
 * validated and written, so switching back loses nothing.
 */
export function changeStepAction<T extends { steps: TriggerStepFormValue[]; allowedUsers: string }>(
  value: T,
  index: number,
  action: TriggerAction,
): T {
  const step = value.steps[index];
  if (step === undefined || step.action === action) return value;
  const changed: TriggerStepFormValue = {
    ...step,
    action,
    maxRuntime:
      step.maxRuntime === defaultMaxRuntime(step)
        ? defaultMaxRuntime({ action, waitKind: step.waitKind })
        : step.maxRuntime,
  };
  return {
    ...value,
    allowedUsers:
      action === "script" && value.allowedUsers.trim() === "*" ? "" : value.allowedUsers,
    steps: value.steps.map((candidate, position) => (position === index ? changed : candidate)),
  };
}

export interface StepOutputFields {
  id: string;
  fields: string[];
}

/** The output fields earlier agent steps declare, for writing a condition that reads them. */
export function earlierStepOutputs(
  value: { steps: readonly TriggerStepFormValue[] },
  index: number,
): StepOutputFields[] {
  return value.steps.slice(0, index).flatMap((step) => {
    if (step.action !== "prompt") return [];
    const fields = schemaFields(step.outputSchema);
    return fields.length === 0 ? [] : [{ id: step.id, fields }];
  });
}

function schemaFields(text: string): string[] {
  const schema = refusedValue(() => parseOutputSchema(text));
  const properties: unknown = schema?.["properties"];
  return typeof properties === "object" && properties !== null && !Array.isArray(properties)
    ? Object.keys(properties)
    : [];
}

function refusedValue<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export type StepListChange =
  | { kind: "remove"; index: number }
  | { kind: "move"; from: number; to: number };

/** Errors are keyed by step position, so a removed or moved step re-keys them with it. */
export function remapStepErrors(
  errors: TriggerFieldErrors,
  change: StepListChange,
): TriggerFieldErrors {
  const remapped: Record<string, string> = {};
  for (const [key, message] of Object.entries(errors)) {
    if (message === undefined) continue;
    const match = /^steps\.(\d+)\.(.+)$/u.exec(key);
    if (match === null) {
      remapped[key] = message;
      continue;
    }
    const index = remapIndex(Number(match[1]), change);
    if (index !== undefined) remapped[`steps.${String(index)}.${match[2] ?? ""}`] = message;
  }
  return remapped;
}

function remapIndex(index: number, change: StepListChange): number | undefined {
  if (change.kind === "remove") {
    if (index === change.index) return undefined;
    return index > change.index ? index - 1 : index;
  }
  return movedIndex(index, change.from, change.to);
}

function movedIndex(index: number, from: number, to: number): number {
  if (index === from) return to;
  const shift = from < to ? -1 : 1;
  const low = Math.min(from, to);
  const high = Math.max(from, to);
  return index >= low && index <= high ? index + shift : index;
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
  if (step.action === "request") return requestErrors(step);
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

function conditionText(text: string): string | undefined {
  return text.trim() === "" ? undefined : text;
}

function parseOutputSchema(text: string): Record<string, unknown> | undefined {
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

function formContinuation(
  step: Pick<TriggerStepFormValue, "continuationMode" | "continuationKey">,
) {
  return ContinuationSchema.parse(
    step.continuationMode === "key"
      ? { mode: "key", key: step.continuationKey }
      : { mode: step.continuationMode },
  );
}

function githubAuthority(step: TriggerStepFormValue) {
  const connection = blankToUndefined(step.githubConnection);
  if (connection === undefined) return undefined;
  const repositories = commaSeparated(step.githubRepositories);
  const permissions = parsePermissions(step.githubPermissions);
  const duration = blankToUndefined(step.githubDuration);
  return {
    connection,
    ...(repositories.length === 0 ? {} : { repositories }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(duration === undefined ? {} : { duration }),
  };
}

// -- Writing a new document ---------------------------------------------------------------------

/** A step as a document writes it. The shorthand run carries no id and always names its continuation. */
export function stepDocument(
  step: TriggerStepFormValue,
  shorthand: boolean,
): Record<string, unknown> {
  const runIf = conditionText(step.runIf);
  const repeat = repeatDocument(step);
  const head = shorthand
    ? {}
    : {
        id: step.id,
        ...(runIf === undefined ? {} : { if: runIf }),
        ...(repeat === undefined ? {} : { repeat }),
        ...retryEntry(step),
      };
  if (step.action === "script") {
    const github = githubAuthority(step);
    return {
      ...head,
      ...(github === undefined ? {} : { github }),
      script: step.script,
      max_runtime: step.maxRuntime.trim(),
    };
  }
  if (step.action === "wait") return waitStepDocument(head, step);
  if (step.action === "request") {
    return { ...head, request: requestDocument(step), max_runtime: step.maxRuntime.trim() };
  }
  if (step.action === "notify") return { ...head, notify: { message: step.notifyMessage } };
  return agentStepDocument(head, step, shorthand);
}

function repeatDocument(step: TriggerStepFormValue) {
  if (step.repeatFrom === "") return undefined;
  return {
    from: step.repeatFrom,
    while: step.repeatWhile,
    max: Number(step.repeatMax.trim()),
    ...(step.repeatExhausted === "continue" ? { on_exhausted: step.repeatExhausted } : {}),
  };
}

/** A wait and a notification have nothing to try again, so they never write `retry`. */
export function retries({ action }: Pick<TriggerStepFormValue, "action">): boolean {
  return action !== "wait" && action !== "notify";
}

function retryDocument(step: TriggerStepFormValue) {
  if (!retries(step) || step.retryMax === "") return undefined;
  const delay = step.retryDelay.trim();
  return {
    max: Number(step.retryMax),
    ...(delay === "" ? {} : { delay }),
    ...(step.retryAny ? { on: "any" } : {}),
  };
}

function retryEntry(step: TriggerStepFormValue) {
  const retry = retryDocument(step);
  return retry === undefined ? {} : { retry };
}

function agentStepDocument(
  head: Record<string, unknown>,
  step: TriggerStepFormValue,
  shorthand: boolean,
): Record<string, unknown> {
  const github = githubAuthority(step);
  const tools = toolsDocument(step.tools);
  const outputSchema = parseOutputSchema(step.outputSchema);
  return {
    ...head,
    agent: agentDocument(step),
    ...(!shorthand && step.continuationMode === "new"
      ? {}
      : { continuation: formContinuation(step) }),
    max_runtime: step.maxRuntime.trim(),
    idle_timeout: step.idleTimeout.trim(),
    ...(step.completeOnTurnEnd ? { complete_on_turn_end: true } : {}),
    ...visibilityDocument(step),
    ...(github === undefined ? {} : { github }),
    ...(tools === undefined ? {} : { tools }),
    prompt: step.prompt,
    ...(outputSchema === undefined ? {} : { output: { schema: outputSchema } }),
  };
}

function waitStepDocument(
  head: Record<string, unknown>,
  step: TriggerStepFormValue,
): Record<string, unknown> {
  const limit = step.waitKind === "delay" ? {} : { max_runtime: step.maxRuntime.trim() };
  return { ...head, wait: waitDocument(step), ...limit };
}

function checksDocument(step: TriggerStepFormValue): Record<string, unknown> {
  const workflows = step.waitWorkflows
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  const poll = blankToUndefined(step.waitPoll);
  return {
    connection: step.waitConnection,
    repo: step.waitRepo.trim(),
    ref: step.waitRef.trim(),
    ...(workflows.length === 0 ? {} : { workflows }),
    ...(poll === undefined ? {} : { poll }),
  };
}

function waitDocument(step: TriggerStepFormValue): Record<string, unknown> {
  if (step.waitKind === "delay") return { delay: step.waitDelay.trim() };
  if (step.waitKind === "github_checks") return { github_checks: checksDocument(step) };
  return {
    approval: step.waitMessage.trim() === "" ? {} : { message: step.waitMessage },
  };
}

/** Only a setting that differs from its default is written. */
function visibilityDocument({ background, autoArchive }: TriggerStepFormValue) {
  return {
    ...(background ? { background: true } : {}),
    ...(autoArchive ? {} : { auto_archive: false }),
  };
}

function agentDocument(step: TriggerStepFormValue): Record<string, unknown> {
  // Only an unfinished draft is written without an agent: a saved trigger is validated first.
  const agent = step.agent === "" ? { provider: "", model: undefined } : splitAgentId(step.agent);
  const providerOptions = parseProviderOptions(step.providerOptions);
  return {
    provider: agent.provider,
    ...(agent.model === undefined ? {} : { model: agent.model }),
    mode: step.mode.trim(),
    ...(blankToUndefined(step.thinkingOptionId) === undefined
      ? {}
      : { thinkingOptionId: step.thinkingOptionId.trim() }),
    ...(providerOptions === undefined ? {} : { options: providerOptions }),
  };
}

// -- Patching an existing document --------------------------------------------------------------

export interface PlannedStep {
  base: YamlPath;
  /** The step as the document has it now; absent for a step this edit adds. */
  previous: TriggerStepFormValue | undefined;
  shorthand: boolean;
}

export interface StepLayout {
  targetBase: YamlPath;
  steps: PlannedStep[];
}

type CreateStepNode = (step: TriggerStepFormValue, shorthand: boolean) => YAMLMap;

export function patchStepLayout(
  document: Document,
  previous: readonly TriggerStepFormValue[],
  next: readonly TriggerStepFormValue[],
  createStep: CreateStepNode = (step, shorthand) =>
    document.createNode(stepDocument(step, shorthand)),
): StepLayout {
  const aliases = yamlAliases(document);
  const layout = applyStepLayout(document, previous, next, createStep);
  if (yamlAliasTargetsChanged(document, aliases)) throw new Error(BROKEN_YAML_ALIAS);
  return layout;
}

/**
 * Makes the document's step structure match the form's and says where each step now lives.
 * A `run` document stays one while the form still has just its plain step, and becomes a list
 * the moment it has more or the step needs an id, a condition or an output schema.
 */
function applyStepLayout(
  document: Document,
  previous: readonly TriggerStepFormValue[],
  next: readonly TriggerStepFormValue[],
  createStep: CreateStepNode,
): StepLayout {
  if (document.has("run")) {
    const [only] = next;
    if (only !== undefined && staysShorthand(previous[0], next)) {
      return patchShorthandLayout(document, previous[0], only, createStep);
    }
    convertRunToSteps(document, previous[0]);
  }
  return patchStepList(document, previous, next, createStep);
}

/**
 * A run keeps its form while the form's step is still plain. An output schema the run already
 * had stays on it; one the form adds moves the document to a list, like an id or a condition.
 */
function staysShorthand(
  previous: TriggerStepFormValue | undefined,
  next: readonly TriggerStepFormValue[],
): boolean {
  const [only] = next;
  if (only === undefined) return false;
  const existingSchema = previous !== undefined && previous.outputSchema.trim() !== "";
  const addsSchema = only.action === "prompt" && only.outputSchema.trim() !== "";
  return (
    next.length === 1 &&
    only.id === SHORTHAND_STEP_ID &&
    conditionText(only.runIf) === undefined &&
    plainStep(only) &&
    (existingSchema || !addsSchema)
  );
}

/** Neither `repeat` nor `retry` has a place in `run:`, and it only runs an agent or a script. */
function plainStep({ action, repeatFrom, retryMax }: TriggerStepFormValue): boolean {
  return (action === "prompt" || action === "script") && repeatFrom === "" && retryMax === "";
}

function patchShorthandLayout(
  document: Document,
  previous: TriggerStepFormValue | undefined,
  next: TriggerStepFormValue,
  createStep: CreateStepNode,
): StepLayout {
  const kept = next.origin === 0;
  if (!kept) {
    requireWritableYaml(document, ["run"]);
    const target = document.getIn(["run", "target"], true);
    const run = createStep(next, true);
    run.items.unshift(document.createPair("target", target));
    document.set("run", run);
  }
  return {
    targetBase: ["run", "target"],
    steps: [{ base: ["run"], previous: kept ? previous : undefined, shorthand: true }],
  };
}

export function convertRunToSteps(
  document: Document,
  previous: Pick<TriggerStepFormValue, "action"> | undefined,
): void {
  requireWritableYaml(document, ["run"]);
  const run = document.get("run", true);
  if (!isMap(run)) throw new Error("Expected a run mapping.");
  const target = run.get("target", true);
  run.delete("target");
  // A list step starts a new agent unless it says otherwise; a run continued the conversation.
  if (previous?.action === "prompt" && !run.has("continuation")) {
    run.set("continuation", document.createNode({ mode: "conversation" }));
  }
  run.items.unshift(document.createPair("id", SHORTHAND_STEP_ID));
  document.delete("run");
  document.set("target", target);
  document.set("steps", document.createNode([run]));
}

function patchStepList(
  document: Document,
  previous: readonly TriggerStepFormValue[],
  next: readonly TriggerStepFormValue[],
  createStep: CreateStepNode,
): StepLayout {
  const sequence = document.get("steps", true);
  if (!isSeq(sequence)) throw new Error("Expected a list of steps.");
  const matches = matchSteps(previous, next);
  if (!sameStepOrder(sequence.items.length, matches)) {
    requireWritableYaml(document, ["steps"]);
    const items = next.map((step, index) => {
      const match = matches[index];
      return match === undefined ? createStep(step, false) : sequence.items[match];
    });
    sequence.items = items;
  }
  return {
    targetBase: ["target"],
    steps: next.map((_, index) => {
      const match = matches[index];
      return {
        base: ["steps", index],
        previous: match === undefined ? undefined : previous[match],
        shorthand: false,
      };
    }),
  };
}

/**
 * Match by source identity so moves and renames retain nodes and new steps start fresh.
 */
function matchSteps(
  previous: readonly TriggerStepFormValue[],
  next: readonly TriggerStepFormValue[],
): (number | undefined)[] {
  return matchStepOrigins(previous.length, next);
}

function matchStepOrigins(
  count: number,
  next: readonly TriggerStepFormValue[],
): (number | undefined)[] {
  const claimed = new Set<number>();
  return next.map((step) => {
    const { origin } = step;
    if (origin === undefined || !Number.isInteger(origin) || origin < 0 || origin >= count) {
      return undefined;
    }
    if (claimed.has(origin)) return undefined;
    claimed.add(origin);
    return origin;
  });
}

function sameStepOrder(count: number, matches: readonly (number | undefined)[]): boolean {
  return matches.length === count && matches.every((match, index) => match === index);
}

/** Writes what changed in one step, leaving every key the form does not own as it was. */
export function patchStep(
  document: Document,
  planned: PlannedStep,
  next: TriggerStepFormValue,
): void {
  const { base, previous, shorthand } = planned;
  if (previous === undefined) return;
  if (!shorthand && previous.id !== next.id) setIfChanged(document, [...base, "id"], next.id);
  if (previous.runIf !== next.runIf) {
    setOptional(document, [...base, "if"], conditionText(next.runIf));
  }
  patchRepeat(document, base, previous, next);
  patchRetry(document, base, previous, next);
  patchOutputSchema(document, base, previous, next);
  if (previous.action !== next.action) dropCalls(document, base, previous);
  if (patchCallStep(document, base, previous, next)) return;
  patchAction(document, planned, previous, next);
}

/** Writes what belongs to a wait, a script or an agent. */
function patchAction(
  document: Document,
  planned: PlannedStep,
  previous: TriggerStepFormValue,
  next: TriggerStepFormValue,
): void {
  const { base } = planned;
  if (next.action === "wait") {
    patchWaitStep(document, planned, next);
    return;
  }
  dropWait(document, base, previous);
  const actionChanged = previous.action !== next.action;
  if (actionChanged || previous.maxRuntime !== next.maxRuntime) {
    setIfChanged(document, [...base, "max_runtime"], next.maxRuntime.trim());
  }
  if (next.action === "script") {
    patchScript(document, planned, next);
    return;
  }
  if (actionChanged) deleteIfPresent(document, [...base, "script"]);
  patchAgentStep(document, planned, next);
}

/** The keys of the actions Hub performs itself, which no other action keeps. */
function dropCalls(document: Document, base: YamlPath, previous: TriggerStepFormValue): void {
  if (previous.action === "request") deleteIfPresent(document, [...base, "request"]);
  if (previous.action === "notify") deleteIfPresent(document, [...base, "notify"]);
}

/** Writes a request or a notify step, and says whether this step is one. */
function patchCallStep(
  document: Document,
  base: YamlPath,
  previous: TriggerStepFormValue,
  next: TriggerStepFormValue,
): boolean {
  if (next.action !== "request" && next.action !== "notify") return false;
  const changed = previous.action !== next.action;
  if (changed) {
    for (const key of [...AGENT_ONLY_KEYS, "script", "wait"]) {
      deleteIfPresent(document, [...base, key]);
    }
  }
  if (next.action === "notify") {
    deleteIfPresent(document, [...base, "max_runtime"]);
    patchNotify(document, base, previous, next);
    return true;
  }
  if (changed || previous.maxRuntime !== next.maxRuntime) {
    setIfChanged(document, [...base, "max_runtime"], next.maxRuntime.trim());
  }
  patchRequest(document, base, previous, next);
  return true;
}

function patchRepeat(
  document: Document,
  base: YamlPath,
  previous: TriggerStepFormValue,
  next: TriggerStepFormValue,
): void {
  const path = [...base, "repeat"];
  if (previous.repeatFrom === "" || next.repeatFrom === "") {
    if (previous.repeatFrom !== next.repeatFrom) {
      setOptional(document, path, repeatDocument(next));
    }
    return;
  }
  if (previous.repeatFrom !== next.repeatFrom) {
    setIfChanged(document, [...path, "from"], next.repeatFrom);
  }
  if (previous.repeatWhile !== next.repeatWhile) {
    setIfChanged(document, [...path, "while"], next.repeatWhile);
  }
  if (previous.repeatMax !== next.repeatMax) {
    setIfChanged(document, [...path, "max"], Number(next.repeatMax.trim()));
  }
  if (previous.repeatExhausted !== next.repeatExhausted) {
    setIfChanged(document, [...path, "on_exhausted"], next.repeatExhausted);
  }
}

function patchRetry(
  document: Document,
  base: YamlPath,
  previous: TriggerStepFormValue,
  next: TriggerStepFormValue,
): void {
  const path = [...base, "retry"];
  const before = retryDocument(previous);
  const after = retryDocument(next);
  if (before === undefined || after === undefined) {
    if (before !== after) setOptional(document, path, after);
    return;
  }
  if (previous.retryMax !== next.retryMax) setIfChanged(document, [...path, "max"], after.max);
  if (previous.retryDelay !== next.retryDelay) {
    setOptional(document, [...path, "delay"], after.delay);
  }
  if (previous.retryAny !== next.retryAny) setOptional(document, [...path, "on"], after.on);
}

function patchOutputSchema(
  document: Document,
  base: YamlPath,
  previous: TriggerStepFormValue,
  next: TriggerStepFormValue,
): void {
  if (next.action !== "prompt") {
    deleteIfPresent(document, [...base, "output"]);
    return;
  }
  if (previous.action === next.action && previous.outputSchema === next.outputSchema) return;
  const schema = parseOutputSchema(next.outputSchema);
  if (schema === undefined) deleteIfPresent(document, [...base, "output"]);
  else setIfChanged(document, [...base, "output", "schema"], schema);
}

const AGENT_ONLY_KEYS = [
  "agent",
  "prompt",
  "continuation",
  "idle_timeout",
  "startup_timeout",
  "github",
  "env",
  "mcp_servers",
  "tools",
  "title",
  "output",
  "outputs",
  "auto_archive",
  "background",
  "complete_on_turn_end",
];

function patchScript(document: Document, planned: PlannedStep, next: TriggerStepFormValue): void {
  const { base, previous } = planned;
  const actionChanged = previous?.action !== next.action;
  if (actionChanged) {
    for (const key of AGENT_ONLY_KEYS) {
      deleteIfPresent(document, [...base, key]);
    }
  }
  if (actionChanged || previous?.script !== next.script) {
    setIfChanged(document, [...base, "script"], next.script);
  }
}

function dropWait(document: Document, base: YamlPath, previous: TriggerStepFormValue): void {
  if (previous.action === "wait") deleteIfPresent(document, [...base, "wait"]);
}

function patchWaitStep(
  document: Document,
  { base, previous }: PlannedStep,
  next: TriggerStepFormValue,
): void {
  const before = previous?.action === "wait" ? previous : undefined;
  if (before === undefined) {
    for (const key of [...AGENT_ONLY_KEYS, "script"]) deleteIfPresent(document, [...base, key]);
  }
  const waitChanged = before === undefined || !sameWait(before, next);
  if (waitChanged) setIfChanged(document, [...base, "wait"], waitDocument(next));
  if (next.waitKind === "delay") deleteIfPresent(document, [...base, "max_runtime"]);
  else if (waitChanged || before.maxRuntime !== next.maxRuntime) {
    setIfChanged(document, [...base, "max_runtime"], next.maxRuntime.trim());
  }
}

function sameWait(before: TriggerStepFormValue, next: TriggerStepFormValue): boolean {
  return (
    before.waitKind === next.waitKind &&
    before.waitMessage === next.waitMessage &&
    before.waitDelay === next.waitDelay &&
    before.waitConnection === next.waitConnection &&
    before.waitRepo === next.waitRepo &&
    before.waitRef === next.waitRef &&
    before.waitWorkflows === next.waitWorkflows &&
    before.waitPoll === next.waitPoll
  );
}

function patchAgentStep(
  document: Document,
  { base, previous, shorthand }: PlannedStep,
  next: TriggerStepFormValue,
): void {
  const before = previous ?? next;
  const changed = (...fields: (keyof TriggerStepFormValue)[]) =>
    before.action !== next.action || fields.some((field) => before[field] !== next[field]);
  patchAgentSettings(document, base, next, changed);
  if (changed("continuationMode", "continuationKey")) {
    if (!shorthand && next.continuationMode === "new") {
      deleteIfPresent(document, [...base, "continuation"]);
    } else {
      setIfChanged(document, [...base, "continuation"], formContinuation(next));
    }
  }
  if (changed("idleTimeout")) {
    setIfChanged(document, [...base, "idle_timeout"], next.idleTimeout.trim());
  }
  if (changed("completeOnTurnEnd")) {
    setOptional(document, [...base, "complete_on_turn_end"], next.completeOnTurnEnd || undefined);
  }
  patchVisibility(document, base, before, next);
  if (changed("githubConnection", "githubRepositories", "githubPermissions", "githubDuration")) {
    patchGitHubAuthority(document, base, next);
  }
  patchTools(document, base, before.tools, next.tools);
  if (changed("prompt")) setIfChanged(document, [...base, "prompt"], next.prompt);
}

/** Written only when the reader changed them, so a document that relies on the defaults still does. */
function patchVisibility(
  document: Document,
  base: YamlPath,
  before: TriggerStepFormValue,
  next: TriggerStepFormValue,
): void {
  if (before.background !== next.background) {
    setIfChanged(document, [...base, "background"], next.background);
  }
  if (before.autoArchive !== next.autoArchive) {
    setIfChanged(document, [...base, "auto_archive"], next.autoArchive);
  }
}

function patchAgentSettings(
  document: Document,
  base: YamlPath,
  next: TriggerStepFormValue,
  changed: (...fields: (keyof TriggerStepFormValue)[]) => boolean,
): void {
  if (changed("agent")) {
    const agent = splitAgentId(next.agent);
    setIfChanged(document, [...base, "agent", "provider"], agent.provider);
    setOptional(document, [...base, "agent", "model"], agent.model);
  }
  if (changed("mode")) setIfChanged(document, [...base, "agent", "mode"], next.mode.trim());
  if (changed("thinkingOptionId")) {
    setOptional(
      document,
      [...base, "agent", "thinkingOptionId"],
      blankToUndefined(next.thinkingOptionId),
    );
  }
  if (changed("providerOptions")) {
    setOptional(
      document,
      [...base, "agent", "options"],
      parseProviderOptions(next.providerOptions),
    );
  }
}

function patchGitHubAuthority(
  document: Document,
  base: YamlPath,
  step: TriggerStepFormValue,
): void {
  const path = [...base, "github"];
  const github = githubAuthority(step);
  if (github === undefined || !isMap(document.getIn(path, true))) {
    setOptional(document, path, github);
    return;
  }
  setIfChanged(document, [...path, "connection"], github.connection);
  setOptional(document, [...path, "repositories"], github.repositories);
  setOptional(document, [...path, "permissions"], github.permissions);
  setOptional(document, [...path, "duration"], github.duration);
}

// -- YAML anchors -------------------------------------------------------------------------------

export function stepOrderMetadata(
  source: Document,
  yaml: string,
  steps: readonly TriggerStepFormValue[],
): StepOrderMetadata {
  return yamlAliases(source).size === 0 ? {} : { stepOrderSource: { yaml, steps } };
}

const STEP_FIELD_PATHS: [TriggerStepField, ...string[]][] = [
  ["id", "id"],
  ["runIf", "if"],
  ["repeatFrom", "repeat", "from"],
  ["repeatWhile", "repeat", "while"],
  ["repeatMax", "repeat", "max"],
  ["repeatExhausted", "repeat", "on_exhausted"],
  ["retryMax", "retry", "max"],
  ["retryDelay", "retry", "delay"],
  ["retryAny", "retry", "on"],
  ["outputSchema", "output"],
  ["agent", "agent", "provider"],
  ["agent", "agent", "model"],
  ["mode", "agent", "mode"],
  ["thinkingOptionId", "agent", "thinkingOptionId"],
  ["providerOptions", "agent", "options"],
  ["continuationMode", "continuation"],
  ["continuationKey", "continuation"],
  ["maxRuntime", "max_runtime"],
  ["idleTimeout", "idle_timeout"],
  ["completeOnTurnEnd", "complete_on_turn_end"],
  ["background", "background"],
  ["autoArchive", "auto_archive"],
  ["githubConnection", "github", "connection"],
  ["githubRepositories", "github", "repositories"],
  ["githubPermissions", "github", "permissions"],
  ["githubDuration", "github", "duration"],
  ["tools", "tools"],
  ["prompt", "prompt"],
  ["script", "script"],
  ["waitKind", "wait"],
  ["waitMessage", "wait", "approval", "message"],
  ["waitDelay", "wait", "delay"],
  ["waitConnection", "wait", "github_checks", "connection"],
  ["waitRepo", "wait", "github_checks", "repo"],
  ["waitRef", "wait", "github_checks", "ref"],
  ["waitWorkflows", "wait", "github_checks", "workflows"],
  ["waitPoll", "wait", "github_checks", "poll"],
  ["requestMethod", "request", "method"],
  ["requestUrl", "request", "url"],
  ["requestHeaders", "request", "headers"],
  ["requestBodyKind", "request", "body"],
  ["requestBody", "request", "body"],
  ["notifyMessage", "notify", "message"],
];

/** The fields of one step that another node of the document shares through a YAML anchor. */
export function sharedStepFields(source: Document, base: YamlPath): TriggerStepField[] {
  const aliases = yamlAliases(source);
  const shared = new Set<TriggerStepField>();
  for (const [field, ...path] of STEP_FIELD_PATHS) {
    if (sharedYamlPath(source, [...base, ...path], aliases)) shared.add(field);
  }
  return [...shared];
}
