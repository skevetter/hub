import { parseDocument } from "yaml";

import { DEFAULT_REQUEST_MAX_RUNTIME } from "../../config/request-step.js";

import type { TriggerFieldErrors } from "./editor.js";
import { refused } from "./editor-text.js";

import { DEFAULT_SCRIPT_MAX_RUNTIME, MAX_TRIGGER_STEPS } from "./schema.js";

import {
  type TriggerAction,
  type TriggerWaitKind,
  DEFAULT_AGENT_MAX_RUNTIME,
  type TriggerStepFormValue,
  newStepFormValue,
  WAIT_MAX_RUNTIMES,
  parseOutputSchema,
} from "./editor-steps.js";
import { patchStepLayout, type StepOrderMetadata } from "./editor-step-yaml.js";

/** Adding, removing and reordering the steps of the form. */

// -- Editing the list ---------------------------------------------------------------------------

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
