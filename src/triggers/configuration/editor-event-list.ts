import { isMap, isScalar, type Document } from "yaml";

import type { TriggerDocument } from "./schema.js";
import { eventDefinition, type EditorEvent } from "./events.js";
import type { TriggerFieldErrors, TriggerFormValue } from "./editor.js";
import { sharedYamlPath, SHARED_YAML_FIELD, yamlAliases } from "./editor-yaml.js";

/** What each event of a trigger owns. The connection is one for all of them. */
const EVENT_KEYS = [
  "event",
  "was",
  "allowedUsers",
  "manualNoCallers",
  "qualifiers",
  "advancedFilters",
  "sharedFields",
  "recurrence",
] as const;

export type TriggerEventValue = Pick<TriggerFormValue, (typeof EVENT_KEYS)[number]>;

function eventPart(view: TriggerFormValue): TriggerEventValue {
  const part: Record<string, unknown> = {};
  for (const key of EVENT_KEYS) if (view[key] !== undefined) part[key] = view[key];
  // Every required key of an event is one of those copied.
  return Object.assign({ event: view.event, allowedUsers: "", qualifiers: {} }, part);
}

/**
 * The form as each of its events sees it, in order. A view is a whole form value whose event
 * fields are that event's, so what reads or edits one event works on any of them.
 */
export function eventViews(form: TriggerFormValue): TriggerFormValue[] {
  const shared: TriggerFormValue = { ...form };
  for (const key of ["was", "manualNoCallers", "advancedFilters", "sharedFields"] as const) {
    delete shared[key];
  }
  delete shared.recurrence;
  return [form, ...(form.otherEvents ?? []).map((part) => Object.assign({}, shared, part))];
}

/** The form after one event's view was edited. */
export function withEventView(
  form: TriggerFormValue,
  index: number,
  view: TriggerFormValue,
): TriggerFormValue {
  if (index === 0) return view;
  const otherEvents = (form.otherEvents ?? []).map((part, at) =>
    at === index - 1 ? eventPart(view) : part,
  );
  return { ...form, connection: view.connection, otherEvents };
}

export function appendEvent(form: TriggerFormValue, view: TriggerFormValue): TriggerFormValue {
  const part = eventPart(view);
  delete part.was;
  return { ...form, otherEvents: [...(form.otherEvents ?? []), part] };
}

/** Drops one event. Removing the first moves the second into its place. */
export function removeEvent(form: TriggerFormValue, index: number): TriggerFormValue {
  const [first, ...rest] = eventViews(form).filter((_, at) => at !== index);
  if (first === undefined) return form;
  const next: TriggerFormValue = { ...first, otherEvents: rest.map(eventPart) };
  if (rest.length === 0) delete next.otherEvents;
  return next;
}

/** The events which name who may start a run, with where each stands in the list. */
export function audienceViews(form: TriggerFormValue) {
  return eventViews(form).flatMap((view, index) =>
    eventDefinition(view.event).audience === "none" ? [] : [{ view, index }],
  );
}

export function audiencesAgree(form: TriggerFormValue): boolean {
  const [first, ...rest] = audienceViews(form);
  return rest.every(
    ({ view }) =>
      view.allowedUsers === first?.view.allowedUsers &&
      view.manualNoCallers === first.view.manualNoCallers,
  );
}

/** Writes one audience to every event which has one. */
export function withSharedAudience(
  form: TriggerFormValue,
  { allowedUsers, manualNoCallers }: TriggerFormValue,
): TriggerFormValue {
  return audienceViews(form).reduce((next, { index }) => {
    const view = eventViews(next)[index];
    if (view === undefined) return next;
    const changed = { ...view, allowedUsers };
    if (manualNoCallers === undefined) delete changed.manualNoCallers;
    else changed.manualNoCallers = manualNoCallers;
    return withEventView(next, index, changed);
  }, form);
}

/** One event's errors, named as the fields of its view. */
export function eventErrors(errors: TriggerFieldErrors, index: number): TriggerFieldErrors {
  if (index === 0) return errors;
  const prefix = `events.${String(index)}.`;
  const own = Object.entries(errors).flatMap(([key, value]) =>
    key.startsWith(prefix) ? [[key.slice(prefix.length), value] as const] : [],
  );
  return Object.fromEntries(own);
}

export function prefixedErrors(errors: TriggerFieldErrors, index: number): TriggerFieldErrors {
  return Object.fromEntries(
    Object.entries(errors).map(([key, value]) => [`events.${String(index)}.${key}`, value]),
  );
}

/** Why events cannot share one form, in words. Undefined when they can. */
export function mixedEventsReason(on: TriggerDocument["on"]): string | undefined {
  const names = Object.keys(on);
  const providers = new Set(names.map((name) => name.split(".", 1)[0]));
  if (providers.size > 1) return "These events come from different services.";
  const connections = new Set(Object.values(on).map(({ connection }) => connection));
  return connections.size > 1 ? "These events use different connections." : undefined;
}

export interface EventChange {
  previous: TriggerFormValue;
  next: TriggerFormValue;
}

/**
 * Renames, removes and adds the entries under `on` so they are the form's events, and returns the
 * pairs whose contents are left to patch.
 */
export function patchEventList(
  document: Document,
  previous: TriggerFormValue,
  next: TriggerFormValue,
  define: (view: TriggerFormValue) => unknown,
): EventChange[] {
  const before = eventViews(previous);
  const after = eventViews(next);
  const claimed = after.map((view, index) => {
    // A trigger read with one event does not say where it came from.
    const was: EditorEvent | undefined =
      view.was ?? (index === 0 && before.length === 1 ? previous.event : undefined);
    return { next: view, previous: before.find(({ event }) => event === was) };
  });
  renameAndRemove(document, before, claimed);
  for (const { previous: old, next: view } of claimed) {
    if (old === undefined) document.setIn(["on", view.event], document.createNode(define(view)));
  }
  return claimed.flatMap(({ previous: old, next: view }) =>
    old === undefined ? [] : [{ previous: old, next: view }],
  );
}

function renameAndRemove(
  document: Document,
  before: readonly TriggerFormValue[],
  claimed: readonly { previous: TriggerFormValue | undefined; next: TriggerFormValue }[],
): void {
  const kept = claimed.filter(({ previous }) => previous !== undefined);
  const unchanged =
    kept.length === before.length &&
    claimed.length === before.length &&
    kept.every(({ previous, next }) => previous?.event === next.event);
  if (unchanged) return;
  if (sharedYamlPath(document, ["on"], yamlAliases(document), false)) {
    throw new Error(SHARED_YAML_FIELD);
  }
  const events = document.getIn(["on"], true);
  if (!isMap(events)) throw new Error("Expected an event mapping.");
  // Find every entry before renaming any, so that two events can trade names.
  const pairs = before.map(({ event }) => {
    const pair = events.items.find(({ key }) => isScalar(key) && key.value === event);
    if (pair === undefined) throw new Error("Expected an event name.");
    return { event, pair };
  });
  for (const { event, pair } of pairs) {
    const taker = kept.find(({ previous }) => previous?.event === event);
    if (taker === undefined) events.items.splice(events.items.indexOf(pair), 1);
    else if (isScalar(pair.key)) pair.key.value = taker.next.event;
  }
}
