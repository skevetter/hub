import { isMap, isSeq, type Document, type YAMLMap } from "yaml";

import {
  blankToUndefined,
  commaSeparated,
  parsePermissions,
  parseProviderOptions,
  splitAgentId,
} from "./editor-text.js";
import { patchTools, toolsDocument } from "./editor-tools.js";
import { patchNotify, patchRequest, requestDocument } from "./editor-request.js";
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

import { SHORTHAND_STEP_ID } from "./steps.js";

import {
  type TriggerStepField,
  type TriggerStepFormValue,
  retries,
  conditionText,
  parseOutputSchema,
  formContinuation,
} from "./editor-steps.js";

/** How the steps of the form are written into a document, new or existing. */

// -- Writing a new document ---------------------------------------------------------------------

/** One step with the plain id and no condition or output schema is the `run` shorthand. */
export function isShorthandSteps(steps: readonly TriggerStepFormValue[]): boolean {
  return staysShorthand(undefined, steps);
}

function githubEntry(step: TriggerStepFormValue) {
  const github = githubAuthority(step);
  return github === undefined ? {} : { github };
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
    return {
      ...head,
      ...githubEntry(step),
      script: step.script,
      max_runtime: step.maxRuntime.trim(),
    };
  }
  if (step.action === "wait") return waitStepDocument(head, step);
  if (step.action === "request") {
    return {
      ...head,
      ...githubEntry(step),
      request: requestDocument(step),
      max_runtime: step.maxRuntime.trim(),
    };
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
    ...githubEntry(step),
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
  patchGitHubAuthority(document, base, previous, next);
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

function hasGitHubFields({ action }: TriggerStepFormValue): boolean {
  return action === "prompt" || action === "script" || action === "request";
}

function patchGitHubAuthority(
  document: Document,
  base: YamlPath,
  previous: TriggerStepFormValue,
  next: TriggerStepFormValue,
): void {
  const path = [...base, "github"];
  if (!hasGitHubFields(next)) {
    if (hasGitHubFields(previous)) deleteIfPresent(document, path);
    return;
  }
  if (
    hasGitHubFields(previous) &&
    previous.githubConnection === next.githubConnection &&
    previous.githubRepositories === next.githubRepositories &&
    previous.githubPermissions === next.githubPermissions &&
    previous.githubDuration === next.githubDuration
  ) {
    return;
  }
  const github = githubAuthority(next);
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

export interface StepOrderMetadata {
  stepOrderSource?: { yaml: string; steps: readonly TriggerStepFormValue[] };
}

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
