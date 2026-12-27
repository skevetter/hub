import {
  recurrenceSummary,
  RecurrenceSchema,
  DEFAULT_RECURRENCE,
  type Recurrence,
} from "../schedule/recurrence.js";
import { hasProgressDestination, PROGRESS_DESTINATION_REQUIRED } from "../progress-events.js";
import { parseDocument, stringify, type Document } from "yaml";
import { writeKeepingSpacing } from "./yaml-spacing.js";
import { parseTriggerDocument } from "./document.js";
import { parseEditorDocument, type ParsedEditorDocument } from "./editor-parse.js";
import {
  addStep,
  changeStepAction,
  earlierStepOutputs,
  moveStep,
  remapStepErrors,
  removeStep,
  stepListEditError,
  stepOrderError,
} from "./editor-step-list.js";
import {
  firstStep,
  patchFirstStep,
  hasScriptStep,
  newStepFormValue,
  projectSteps,
  yamlOnlySteps,
  stepFormErrors,
  type TriggerAction,
  type TriggerStepField,
  type TriggerStepFormValue,
} from "./editor-steps.js";
import {
  isShorthandSteps,
  patchStep,
  patchStepLayout,
  sharedStepFields,
  stepDocument,
  stepOrderMetadata,
  type StepOrderMetadata,
} from "./editor-step-yaml.js";
import { blankToUndefined, commaSeparated, incompleteReason, refused } from "./editor-text.js";
import {
  assertDocument,
  BROKEN_YAML_ALIAS,
  deleteIfPresent,
  isYamlAliasRefusal,
  sameValue,
  setIfChanged,
  setOptional,
  SHARED_YAML_FIELD,
  sharedYamlPath,
  yamlAliases,
} from "./editor-yaml.js";
import { messageFormFields, patchMessageFlags } from "./editor-messages.js";
import {
  concurrencyErrors,
  patchConcurrency,
  readConcurrency,
  writtenConcurrency,
  type ConcurrencyFormValue,
} from "./editor-concurrency.js";
import {
  limitsErrors,
  patchLimits,
  readLimits,
  writtenLimits,
  type LimitsFormValue,
} from "./editor-limits.js";
import { IDENTIFIER, TriggerFilterSchema, type TriggerDocument } from "./schema.js";
import { normalizeSteps } from "./steps.js";
import { fallbackDaemonErrors, formDaemons, targetDaemonValue } from "./editor-daemons.js";

import {
  EDITOR_EVENTS,
  eventDefinition,
  hasReplyDestination,
  isEditorEvent,
  replyMessageError,
  SCRIPT_NOTIFICATION_REASONS,
  type EditorEvent,
  type QualifierValues,
  type QualifierDefinition,
  type QualifierKey,
} from "./events.js";
import { authoredCount, authoredItemNumber } from "./editor-numbers.js";
import {
  appendEvent,
  eventViews,
  mixedEventsReason,
  patchEventList,
  prefixedErrors,
  type TriggerEventValue,
} from "./editor-event-list.js";

export {
  addStep,
  changeStepAction,
  earlierStepOutputs,
  firstStep,
  patchFirstStep,
  moveStep,
  newStepFormValue,
  remapStepErrors,
  removeStep,
  stepListEditError,
};
export type { TriggerAction, TriggerStepField, TriggerStepFormValue };
export type { ConcurrencyFormValue } from "./editor-concurrency.js";
export { splitAgentId } from "./editor-text.js";

export interface TriggerFormValue extends StepOrderMetadata {
  name: string;
  enabled: boolean;
  progressMessage?: boolean;
  replyMessage?: boolean;
  event: EditorEvent;
  connection: string;
  allowedUsers: string;
  manualNoCallers?: boolean;
  qualifiers: QualifierValues;
  advancedFilters?: string[];
  sharedFields?: TriggerFormField[];
  recurrence?: Recurrence;
  /** The name this event has in the document. Set when the document holds several. */
  was?: EditorEvent;
  /** The events after the first, from the same service and connection. */
  otherEvents?: TriggerEventValue[];
  daemon: string;
  /** Daemons tried after `daemon`, in order. Absent when the trigger names one. */
  fallbackDaemons?: string[];
  cwd: string;
  /** The whole-run deadline. Empty leaves it to the steps' own limits. */
  runMaxRuntime: string;
  /** How many runs may go at once. Absent, or with a blank limit, means any number. */
  concurrency?: ConcurrencyFormValue;
  /** When Hub stops starting runs. Absent means never. */
  limits?: LimitsFormValue;
  /** What the trigger runs, in order. One plain step is written as `run`, several as `steps`. */
  steps: TriggerStepFormValue[];
}

export type TriggerFormField =
  | Exclude<keyof TriggerFormValue, keyof StepOrderMetadata>
  | `qualifiers.${QualifierKey}`
  | `events.${number}.${string}`
  | `steps.${number}.${TriggerStepField}`;

const STEP_FIELD_KEY = /^steps\.(\d+)\.(.+)$/u;

/** Whether a field, or a field of one step, is shared with another through a YAML anchor. */
export function sharedYamlField(
  form: TriggerFormValue,
  field: TriggerFormField,
): { disabled?: true; description?: string } {
  const step = STEP_FIELD_KEY.exec(field);
  const shared =
    step === null
      ? form.sharedFields?.includes(field) === true
      : (form.steps[Number(step[1])]?.sharedFields as readonly string[] | undefined)?.includes(
          step[2] ?? "",
        ) === true;
  return shared ? { disabled: true, description: SHARED_YAML_FIELD } : {};
}

const GITHUB_TEXT_KEYS: readonly QualifierKey[] = ["pattern", "contains", "exclude_contains"];

export type TriggerFormProjection =
  | { status: "editable"; value: TriggerFormValue }
  | { status: "yaml_only"; reason: string };

export function projectTriggerForm(yaml: string): TriggerFormProjection {
  const parsed = parseEditorDocument(yaml);
  if (!parsed.success) return { status: "yaml_only", reason: parsed.error };
  const mixed = mixedEventsReason(parsed.data.on);
  if (mixed !== undefined) return { status: "yaml_only", reason: mixed };
  return projectEvents(parsed, yaml);
}

/** One event's fields, or why the form cannot show it. */
function projectEvent(
  parsed: ParsedEditorDocument,
  [event, definition]: [string, TriggerDocument["on"][string]],
) {
  if (!isEditorEvent(event)) return `The form does not support the ${event} event.`;
  const ownedKeys = eventFilterKeys(event);
  const advancedFilters = [
    ...Object.keys(definition.filters ?? {}),
    ...(parsed.unknownFilters[event] ?? []),
  ].filter((key) => !ownedKeys.has(key));
  const sharedFields = sharedTriggerFields(parsed.source, event);
  return {
    ...toEventValue(event, definition),
    ...(advancedFilters.length === 0 ? {} : { advancedFilters }),
    ...(sharedFields.length === 0 ? {} : { sharedFields }),
  };
}

function projectEvents(parsed: ParsedEditorDocument, yaml: string): TriggerFormProjection {
  const trigger = parsed.data;
  const entries = Object.entries(trigger.on);
  const events: (TriggerEventValue & { connection: string })[] = [];
  for (const entry of entries) {
    const event = projectEvent(parsed, entry);
    if (typeof event === "string") return { status: "yaml_only", reason: event };
    events.push(entries.length === 1 ? event : { ...event, was: event.event });
  }
  const [first, ...others] = events;
  if (first === undefined) return { status: "yaml_only", reason: "The trigger has no event." };
  const { target, steps, shorthand } = normalizeSteps(trigger);
  const projected = projectSteps(steps);
  if (projected === undefined) {
    return { status: "yaml_only", reason: `${yamlOnlySteps(steps)} can only be edited in YAML.` };
  }
  // A connection written once and shared through an anchor is read-only for every event.
  const sharedConnection = others.some(({ sharedFields }) => sharedFields?.includes("connection"));
  const value: TriggerFormValue = {
    name: trigger.name,
    enabled: trigger.enabled,
    ...messageFormFields(trigger),
    ...first,
    ...(sharedConnection
      ? { sharedFields: [...new Set([...(first.sharedFields ?? []), "connection" as const])] }
      : {}),
    ...(others.length === 0
      ? {}
      : { otherEvents: others.map(({ connection: _connection, ...event }) => event) }),
    ...formDaemons(target),
    cwd: target.cwd,
    runMaxRuntime: trigger.max_runtime ?? "",
    ...readConcurrency(trigger.concurrency),
    ...readLimits(trigger.limits),
    steps: projected.map((step, index) =>
      withSharedFields(
        step,
        sharedStepFields(parsed.source, shorthand ? ["run"] : ["steps", index]),
      ),
    ),
    ...stepOrderMetadata(parsed.source, yaml, projected),
  };
  return { status: "editable", value };
}

function withSharedFields(
  step: TriggerStepFormValue,
  shared: TriggerStepField[],
): TriggerStepFormValue {
  return shared.length === 0 ? step : { ...step, sharedFields: shared };
}

function sharedTriggerFields(source: Document, event: EditorEvent): TriggerFormField[] {
  const aliases = yamlAliases(source);
  if (aliases.size === 0) return [];

  const eventPath = ["on", event];
  const targetBase = source.has("run") ? ["run", "target"] : ["target"];
  const fields: [TriggerFormField, ...string[]][] = [
    ["name", "name"],
    ["enabled", "enabled"],
    ["progressMessage", "progress_message"],
    ["replyMessage", "reply_message"],
    ["event", "on"],
    ["connection", ...eventPath, "connection"],
    ["allowedUsers", ...eventPath, "filters", "from_users"],
    ["recurrence", ...eventPath, "recurrence"],
    ["daemon", ...targetBase, "daemon"],
    ["cwd", ...targetBase, "cwd"],
    ["runMaxRuntime", "max_runtime"],
    ["concurrency", "concurrency"],
    ["limits", "limits"],
    ["steps", "steps"],
  ];
  const definition = eventDefinition(event);
  const keys = new Set(definition.qualifiers.map(({ key }) => key));
  if (definition.provider === "github") {
    for (const key of GITHUB_TEXT_KEYS) keys.add(key);
  }
  for (const key of keys) fields.push([`qualifiers.${key}`, ...eventPath, "filters", key]);
  const shared = new Set<TriggerFormField>();
  for (const [field, ...path] of fields) {
    if (sharedYamlPath(source, path, aliases, field !== "event")) shared.add(field);
  }
  return [...shared];
}

function toEventValue(event: EditorEvent, definition: TriggerDocument["on"][string]) {
  return {
    event,
    connection: definition.connection ?? "",
    allowedUsers: definition.filters?.from_users?.join(", ") ?? defaultAudience(event),
    ...(event === "manual.run" && definition.filters?.from_users?.length === 0
      ? { manualNoCallers: true }
      : {}),
    qualifiers: readQualifiers(event, definition.filters),
    recurrence: definition.recurrence ?? DEFAULT_RECURRENCE,
  };
}

/** Patch only form-owned YAML nodes, retaining comments, ordering, and advanced nodes. */
export function patchTriggerYaml(yaml: string, value: TriggerFormValue): string {
  return patchExistingTrigger(yaml, value).yaml;
}

function patchExistingTrigger(
  yaml: string,
  value: TriggerFormValue,
): { yaml: string; refusal?: string } {
  const projection = projectTriggerForm(yaml);
  if (projection.status !== "editable") throw new Error(projection.reason);
  const previous = projection.value;
  const unchanged = sameFormValue(previous, value);
  if (unchanged && value.progressMessage !== false && value.replyMessage !== false) return { yaml };
  const refusal = stepOrderError(previous, value.steps);
  if (refusal !== undefined) return { yaml, refusal };
  if (!unchanged) validateFormValue(value);

  const document = parseDocument(yaml, { compat: ["timestamp"] });
  assertDocument(document);
  try {
    patchExistingDocument(document, previous, value, unchanged);
    return { yaml: writeKeepingSpacing(yaml, document) };
  } catch (cause) {
    if (isYamlAliasRefusal(cause)) return { yaml, refusal: BROKEN_YAML_ALIAS };
    throw cause;
  }
}

function patchExistingDocument(
  document: Document,
  previous: TriggerFormValue,
  value: TriggerFormValue,
  unchanged: boolean,
): void {
  patchMessageFlags(document, previous, value);
  if (unchanged) return;
  if (previous.name !== value.name) setIfChanged(document, ["name"], value.name);
  if (previous.enabled !== value.enabled) setIfChanged(document, ["enabled"], value.enabled);
  for (const pair of patchEventList(document, previous, value, formEventDefinition)) {
    patchEvent(document, pair.previous, pair.next);
  }
  patchConcurrency(document, previous.concurrency, value.concurrency);
  patchLimits(document, previous.limits, value.limits);
  patchRun(document, previous, value);
}

function patchRun(document: Document, previous: TriggerFormValue, next: TriggerFormValue): void {
  if (previous.runMaxRuntime !== next.runMaxRuntime) {
    setOptional(document, ["max_runtime"], blankToUndefined(next.runMaxRuntime));
  }
  const layout = patchStepLayout(document, previous.steps, next.steps);
  if (!sameValue(targetDaemonValue(previous), targetDaemonValue(next))) {
    setIfChanged(document, [...layout.targetBase, "daemon"], targetDaemonValue(next));
  }
  if (previous.cwd !== next.cwd) setIfChanged(document, [...layout.targetBase, "cwd"], next.cwd);
  for (const [index, planned] of layout.steps.entries()) {
    const step = next.steps[index];
    if (step !== undefined) patchStep(document, planned, step);
  }
}

function patchEvent(document: Document, previous: TriggerFormValue, next: TriggerFormValue) {
  const changed = previous.event !== next.event;
  const eventPath = ["on", next.event];
  patchEventConnection(document, [...eventPath, "connection"], { previous, next, changed });
  if (changed || !sameValue(previous.recurrence, next.recurrence)) {
    setOptional(
      document,
      [...eventPath, "recurrence"],
      next.event === "schedule.tick" ? (next.recurrence ?? DEFAULT_RECURRENCE) : undefined,
    );
  }
  const filterPath = [...eventPath, "filters"];
  if (next.event === "schedule.tick") deleteIfPresent(document, filterPath);
  else patchEventFilters(document, filterPath, previous, next);
}

function patchEventConnection(
  document: Document,
  path: string[],
  {
    previous,
    next,
    changed,
  }: { previous: TriggerFormValue; next: TriggerFormValue; changed: boolean },
): void {
  if (eventDefinition(next.event).origin === "hub") {
    if (changed) deleteIfPresent(document, path);
  } else if (changed || previous.connection !== next.connection) {
    setIfChanged(document, path, next.connection);
  }
}

function patchEventFilters(
  document: Document,
  path: string[],
  previous: TriggerFormValue,
  next: TriggerFormValue,
): void {
  const after = eventDefinition(next.event);
  const sameProvider = eventDefinition(previous.event).provider === after.provider;
  removeAdvancedFilters(document, path, { previous, next, sameProvider });
  const owned = eventFilterKeys(next.event);
  for (const key of eventFilterKeys(previous.event)) {
    if (!owned.has(key) || !sameProvider) deleteIfPresent(document, [...path, key]);
  }
  if (needsActorFilter(next) && audienceChanged(previous, next)) {
    setOptional(document, [...path, "from_users"], authoredAudience(next));
  }
  for (const qualifier of after.qualifiers) {
    const draft = next.qualifiers[qualifier.key];
    if (!sameProvider || previous.qualifiers[qualifier.key] !== draft) {
      setOptional(document, [...path, qualifier.key], authoredQualifier(qualifier, draft));
    }
  }
}

function removeAdvancedFilters(
  document: Document,
  path: string[],
  {
    previous,
    next,
    sameProvider,
  }: {
    previous: TriggerFormValue;
    next: TriggerFormValue;
    sameProvider: boolean;
  },
): void {
  for (const key of previous.advancedFilters ?? []) {
    if (sameProvider && carriedGitHubText(next, key)) continue;
    if (previous.event !== next.event || next.advancedFilters?.length === 0) {
      deleteIfPresent(document, [...path, key]);
    }
  }
}

function audienceChanged(previous: TriggerFormValue, next: TriggerFormValue): boolean {
  return (
    (previous.event !== next.event &&
      eventDefinition(previous.event).provider !== eventDefinition(next.event).provider) ||
    previous.allowedUsers !== next.allowedUsers ||
    previous.manualNoCallers !== next.manualNoCallers
  );
}

export type TriggerYamlResult =
  | { status: "ok"; yaml: string }
  | { status: "invalid_document"; yaml: string; reason: string }
  | { status: "incomplete"; reason: string };

/**
 * The YAML a form amounts to: the canonical document patched where one exists, a fresh document
 * where it does not.
 *
 * A half-filled trigger has no document at all — `run.target.daemon` and `run.agent.provider` have
 * no empty representation — so the caller is told which field is still missing. Handing back a
 * reason rather than throwing is what lets a screen disable the YAML view and say why beside the
 * control, instead of surfacing a stray exception somewhere far from the field that caused it.
 */
export function mergeTriggerForm(yaml: string, value: TriggerFormValue): TriggerYamlResult {
  let patched: string;
  try {
    const result =
      yaml.trim() === "" ? { yaml: createTriggerYaml(value) } : patchExistingTrigger(yaml, value);
    if (result.refusal !== undefined) return { status: "incomplete", reason: result.refusal };
    patched = result.yaml;
  } catch (cause) {
    return { status: "incomplete", reason: incompleteReason(cause) };
  }
  try {
    parseTriggerDocument(patched);
    return { status: "ok", yaml: patched };
  } catch (cause) {
    return { status: "invalid_document", yaml: patched, reason: incompleteReason(cause) };
  }
}

export function createTriggerYaml(value: TriggerFormValue, { unfinished = false } = {}): string {
  if (!unfinished) validateFormValue(value);
  const trigger = {
    name: value.name,
    enabled: value.enabled,
    on: Object.fromEntries(
      eventViews(value).map((view) => [view.event, formEventDefinition(view)]),
    ),
    ...(value.progressMessage === true ? { progress_message: true } : {}),
    ...(value.replyMessage === true ? { reply_message: true } : {}),
    ...writtenConcurrency(value.concurrency),
    ...writtenLimits(value.limits),
  };
  const runMaxRuntime = blankToUndefined(value.runMaxRuntime);
  const target = { daemon: targetDaemonValue(value), cwd: value.cwd };
  const document = {
    ...trigger,
    ...(runMaxRuntime === undefined ? {} : { max_runtime: runMaxRuntime }),
    ...(isShorthandSteps(value.steps)
      ? { run: { target, ...stepDocument(firstStep(value), true) } }
      : { target, steps: value.steps.map((step) => stepDocument(step, false)) }),
  };
  return stringify(document, { lineWidth: 0, compat: ["timestamp"] });
}

function formEventDefinition(value: TriggerFormValue): TriggerDocument["on"][string] {
  if (value.event === "schedule.tick")
    return { recurrence: value.recurrence ?? DEFAULT_RECURRENCE };
  const definition = eventDefinition(value.event);
  const filters = Object.fromEntries(
    definition.qualifiers.flatMap((qualifier) => {
      const selection = authoredQualifier(qualifier, value.qualifiers[qualifier.key]);
      return selection === undefined ? [] : [[qualifier.key, selection]];
    }),
  );
  const audience = authoredAudience(value);
  if (audience !== undefined) filters["from_users"] = audience;
  return {
    ...(definition.origin === "provider" ? { connection: value.connection } : {}),
    ...(Object.keys(filters).length === 0 ? {} : { filters }),
  };
}

export function needsActorFilter(value: Pick<TriggerFormValue, "event">): boolean {
  return eventDefinition(value.event).audience !== "none";
}

function defaultAudience(event: EditorEvent): string {
  return eventDefinition(event).audience === "wildcard" ? "*" : "";
}

function authoredAudience(value: TriggerFormValue): string[] | undefined {
  if (!needsActorFilter(value)) return undefined;
  const names = commaSeparated(value.allowedUsers);
  if (isManualNoCallers(value)) return [];
  if (value.event === "manual.run" && names.length === 1 && names[0] === "*") return undefined;
  return names.length === 0 ? undefined : names;
}

export function isManualNoCallers(value: TriggerFormValue): boolean {
  return (
    value.event === "manual.run" &&
    !hasScriptStep(value) &&
    value.manualNoCallers === true &&
    value.allowedUsers === ""
  );
}

function eventFilterKeys(event: EditorEvent): Set<string> {
  return new Set([
    ...eventDefinition(event).qualifiers.map(({ key }) => key),
    ...(needsActorFilter({ event }) ? ["from_users"] : []),
  ]);
}

function workingDirectoryErrors(value: TriggerFormValue): TriggerFieldErrors {
  const cwd = value.cwd.trim();
  if (cwd.length === 0) return { cwd: "Working directory is required." };
  return cwd.startsWith("/") ? {} : { cwd: "Working directory must be an absolute path." };
}

function progressMessageErrors(value: TriggerFormValue): TriggerFieldErrors {
  const unsupported = eventViews(value).some(({ event }) => !hasProgressDestination(event));
  return value.progressMessage === true && unsupported
    ? { progressMessage: PROGRESS_DESTINATION_REQUIRED }
    : {};
}

function recurrenceErrors(value: TriggerFormValue): TriggerFieldErrors {
  if (value.event !== "schedule.tick") return {};
  const parsed = RecurrenceSchema.safeParse(value.recurrence ?? DEFAULT_RECURRENCE);
  if (parsed.success) return {};
  const [issue] = parsed.error.issues;
  if (issue === undefined)
    throw new TypeError("Cannot read properties of undefined (reading 'message')");
  return { recurrence: issue.message };
}

/** What is wrong with each field, keyed by the field that has to change. */
export type TriggerFieldErrors = Partial<Record<TriggerFormField, string>>;

/**
 * Every reason this form cannot become a trigger document, addressed to the field that owns it.
 *
 * One list, because a form that refuses to submit and a form that marks its fields have to agree
 * about why: the same call feeds the errors drawn beside each control and the single sentence
 * `mergeTriggerForm` reports when the document cannot be written at all. Insertion order is the
 * order the fields appear on screen, so "the first problem" is the topmost one.
 */
export function triggerFormErrors(value: TriggerFormValue): TriggerFieldErrors {
  const errors = triggerEventErrors(value);
  if (value.daemon.trim().length === 0) errors.daemon = "Daemon is required.";
  Object.assign(errors, fallbackDaemonErrors(value));
  Object.assign(errors, workingDirectoryErrors(value));
  Object.assign(errors, concurrencyErrors(value.concurrency));
  Object.assign(errors, limitsErrors(value.limits));
  Object.assign(errors, stepFormErrors(value.steps));
  return errors;
}

function triggerEventErrors(value: TriggerFormValue): TriggerFieldErrors {
  const errors: TriggerFieldErrors = {};
  const name = value.name.trim();
  if (name.length === 0) errors.name = "Trigger name is required.";
  else if (!IDENTIFIER.test(name)) {
    errors.name = "Use lowercase letters, digits, and hyphens, starting with a letter.";
  }
  if (eventDefinition(value.event).origin === "provider") {
    if (value.connection.trim().length === 0) errors.connection = "Connection is required.";
  }
  Object.assign(errors, progressMessageErrors(value));
  Object.assign(errors, replyErrors(value));
  for (const [index, view] of eventViews(value).entries()) {
    const own = oneEventErrors(view);
    Object.assign(errors, index === 0 ? own : prefixedErrors(own, index));
  }
  return errors;
}

function replyErrors(value: TriggerFormValue): TriggerFieldErrors {
  if (value.replyMessage !== true) return {};
  for (const view of eventViews(value)) {
    const error = replyMessageError(view.event, commaSeparated(view.allowedUsers));
    if (error !== undefined) return { replyMessage: error };
  }
  return {};
}

function oneEventErrors(view: TriggerFormValue): TriggerFieldErrors {
  return {
    ...(needsActorFilter(view) ? actorErrors(view) : {}),
    ...qualifierErrors(view),
    ...scriptEventErrors(view),
    ...recurrenceErrors(view),
  };
}

function qualifierErrors(value: TriggerFormValue): TriggerFieldErrors {
  const errors: TriggerFieldErrors = {};
  for (const qualifier of eventDefinition(value.event).qualifiers) {
    const selection = value.qualifiers[qualifier.key];
    const error =
      qualifier.required && (selection === undefined || selection.trim().length === 0)
        ? `${qualifier.label} is required.`
        : refused(() => authoredQualifier(qualifier, selection));
    if (error !== undefined) errors[`qualifiers.${qualifier.key}`] = error;
  }
  return errors;
}

function actorErrors(value: TriggerFormValue): TriggerFieldErrors {
  if (isManualNoCallers(value)) return {};
  const named = commaSeparated(value.allowedUsers);
  if (hasScriptStep(value)) {
    return named.length === 0 || named.includes("*")
      ? { allowedUsers: "Name the people allowed to start a script. It cannot run for everyone." }
      : {};
  }
  const audience = eventDefinition(value.event).audience;
  if (audience === "wildcard") {
    return named.length === 0
      ? { allowedUsers: "Name at least one caller, or let everyone trigger it." }
      : {};
  }
  return named.includes("*") || (audience === "named" && named.length === 0)
    ? { allowedUsers: "Enter specific Linear user IDs." }
    : {};
}

/** A notification has no actor, so a script on it must narrow by repository or reason. */
function scriptEventErrors(value: TriggerFormValue): TriggerFieldErrors {
  if (!hasScriptStep(value)) return {};
  if (value.event !== "github.notification") return {};
  const errors: TriggerFieldErrors = {};
  const repo = value.qualifiers.repo?.trim() ?? "";
  const reason = value.qualifiers.reason?.trim() ?? "";
  const allowed = SCRIPT_NOTIFICATION_REASONS.join(", ");
  if (repo === "") {
    errors["qualifiers.repo"] =
      "A script on a notification needs a repository, so unrelated notifications cannot run code.";
  }
  if (reason === "") {
    errors["qualifiers.reason"] = `A script on a notification needs a reason: ${allowed}.`;
  } else if (!(SCRIPT_NOTIFICATION_REASONS as readonly string[]).includes(reason)) {
    errors["qualifiers.reason"] =
      `A script cannot run for "${reason}": third parties can cause that notification. Use one of ${allowed}.`;
  }
  return errors;
}

function validateFormValue(value: TriggerFormValue): void {
  const [message] = Object.values(triggerFormErrors(value));
  if (message !== undefined) throw new Error(message);
}

function sameFormValue(left: TriggerFormValue, right: TriggerFormValue): boolean {
  return sameValue(left, right);
}

/** The events of the first one's service which the trigger does not listen to yet. */
export function addableEvents(value: TriggerFormValue): EditorEvent[] {
  const { provider } = eventDefinition(value.event);
  const used = new Set(eventViews(value).map(({ event }) => event));
  return EDITOR_EVENTS.filter(
    (event) => eventDefinition(event).provider === provider && !used.has(event),
  );
}

/** A further event starts on the same repository and audience, with no filters of its own. */
export function addTriggerEvent(value: TriggerFormValue): TriggerFormValue {
  const [event] = addableEvents(value);
  if (event === undefined) return value;
  const next = changeTriggerEvent({ ...value, advancedFilters: [] }, event);
  const { repo } = value.qualifiers;
  const view = { ...next, qualifiers: repo === undefined ? {} : { repo } };
  delete view.advancedFilters;
  delete view.sharedFields;
  return {
    ...appendEvent(value, view),
    ...disabledMessageFields(value, event),
  };
}

/** Provider-bound state and qualifier compatibility belong to the form model. */
export function changeTriggerEvent(value: TriggerFormValue, event: EditorEvent): TriggerFormValue {
  if (value.event === event) return value;
  const previous = eventDefinition(value.event);
  const next = eventDefinition(event);
  const sameProvider = previous.provider === next.provider;
  const qualifiers = sameProvider ? carriedQualifiers(value, previous, next) : {};
  const namedAudience = value.allowedUsers !== "" && value.allowedUsers !== "*";
  const nextAudience = namedAudience ? "" : defaultAudience(event);
  const result = {
    ...value,
    event,
    qualifiers,
    allowedUsers: sameProvider ? value.allowedUsers : nextAudience,
    connection: sameProvider ? value.connection : "",
    ...(event === "schedule.tick" ? {} : { recurrence: DEFAULT_RECURRENCE }),
    ...disabledMessageFields(value, event),
  };
  if (value.advancedFilters !== undefined) result.advancedFilters = [];
  delete result.manualNoCallers;
  return result;
}

function carriedQualifiers(
  value: TriggerFormValue,
  previous: ReturnType<typeof eventDefinition>,
  next: ReturnType<typeof eventDefinition>,
): QualifierValues {
  const qualifiers: QualifierValues = {};
  for (const qualifier of next.qualifiers) {
    const compatible =
      (next.provider === "github" && GITHUB_TEXT_KEYS.includes(qualifier.key)) ||
      previous.qualifiers.some(
        (candidate) => candidate.key === qualifier.key && candidate.kind === qualifier.kind,
      );
    if (!compatible) continue;
    const selection = value.qualifiers[qualifier.key];
    if (selection !== undefined) qualifiers[qualifier.key] = selection;
  }
  return qualifiers;
}

function disabledMessageFields(value: TriggerFormValue, event: EditorEvent) {
  return {
    ...(value.progressMessage === true && !hasProgressDestination(event)
      ? { progressMessage: false }
      : {}),
    ...(value.replyMessage === true && !hasReplyDestination(event) ? { replyMessage: false } : {}),
  };
}

export function droppedTriggerRules(previous: TriggerFormValue, next: TriggerFormValue): string[] {
  if (previous.event === next.event) return [];
  const before = eventDefinition(previous.event);
  const after = eventDefinition(next.event);
  const sameProvider = before.provider === after.provider;
  const dropped = before.qualifiers
    .filter(
      ({ key }) => previous.qualifiers[key] !== undefined && next.qualifiers[key] === undefined,
    )
    .map(({ label }) => label);
  dropped.push(
    ...(previous.advancedFilters ?? []).filter(
      (key) => !sameProvider || !carriedGitHubText(next, key),
    ),
  );
  if (!sameProvider && previous.connection !== "") dropped.push("Connection");
  if (!sameProvider && hasAuthoredAudience(previous)) dropped.push("Audience");
  appendDroppedEventOptions(dropped, previous, next);
  return dropped;
}

function hasAuthoredAudience(previous: TriggerFormValue): boolean {
  return (
    needsActorFilter(previous) &&
    (isManualNoCallers(previous) || (previous.allowedUsers !== "" && previous.allowedUsers !== "*"))
  );
}

function appendDroppedEventOptions(
  dropped: string[],
  previous: TriggerFormValue,
  next: TriggerFormValue,
): void {
  if (previous.event === "schedule.tick" && next.event !== previous.event) dropped.push("Schedule");
  if (previous.progressMessage === true && next.progressMessage === false) {
    dropped.push("Live progress messages");
  }
  if (previous.replyMessage === true && next.replyMessage === false) dropped.push("Agent reply");
}

function carriedGitHubText(value: TriggerFormValue, key: string): boolean {
  const definition = eventDefinition(value.event);
  return (
    definition.provider === "github" &&
    definition.qualifiers.some(
      (qualifier) =>
        qualifier.key === key &&
        GITHUB_TEXT_KEYS.includes(qualifier.key) &&
        value.qualifiers[qualifier.key] !== undefined,
    )
  );
}

function readQualifiers(
  event: EditorEvent,
  filters: TriggerDocument["on"][string]["filters"],
): QualifierValues {
  const values: QualifierValues = {};
  const definition = eventDefinition(event);
  if (definition.provider === "github") {
    for (const key of GITHUB_TEXT_KEYS) {
      const value = filters?.[key];
      if (typeof value === "string") values[key] = value;
    }
  }
  for (const qualifier of definition.qualifiers) {
    const value = filters?.[qualifier.key];
    if (Array.isArray(value)) values[qualifier.key] = value.join("\n");
    else if (typeof value === "string") values[qualifier.key] = value;
    else if (value !== undefined) values[qualifier.key] = JSON.stringify(value, null, 2);
  }
  return values;
}

function authoredQualifier(qualifier: QualifierDefinition, value: string | undefined) {
  if (value === undefined || value === "") return undefined;
  if (qualifier.kind === "list") {
    const entries = value.split("\n").filter((entry) => entry.trim() !== "");
    return entries.length === 0 ? undefined : entries;
  }
  if (qualifier.kind === "flag") return value === "true" ? true : undefined;
  if (qualifier.kind === "count") return authoredCount(qualifier.label, value);
  if (qualifier.kind === "number") return authoredItemNumber(qualifier.label, value);
  return qualifier.kind === "inputs" ? authoredInputs(value) : authoredText(qualifier.key, value);
}

function authoredText(key: QualifierKey, value: string): string | undefined {
  return GITHUB_TEXT_KEYS.includes(key) ? value : blankToUndefined(value);
}

function authoredInputs(value: string) {
  if (value.trim() === "") return undefined;
  try {
    return TriggerFilterSchema.shape.inputs.unwrap().parse(JSON.parse(value));
  } catch {
    throw new Error("Input matches must be a JSON object with string, number, or boolean values.");
  }
}

/**
 * A trigger's event as a list row reads it: the kind first, so a schedule never passes for a
 * manual run, then what narrows it — when a schedule fires, or which connection an event
 * arrives through.
 */
export function describeTriggerEvent(
  value: TriggerFormValue | null,
  event: string,
): { kind: string; detail?: string } {
  const kind = isEditorEvent(event) ? eventDefinition(event).label : event;
  if (value?.event === "schedule.tick") {
    return { kind, detail: recurrenceSummary(value.recurrence ?? DEFAULT_RECURRENCE) };
  }
  if (value === null || value.connection === "") return { kind };
  return { kind, detail: value.connection };
}
