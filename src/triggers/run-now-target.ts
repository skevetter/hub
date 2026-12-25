import type { CompiledTrigger } from "../config/compiler.js";
import { parseProjectConfiguration } from "../configuration/store.js";
import type { Database, OrganizationTriggerRecord } from "../db/types.js";
import { compileTriggerDocument } from "./configuration/index.js";
import type { RunNowForm, RunNowInput } from "./run-now-form.js";
import {
  manualRunEligibility,
  type ManualRunEligibility,
  type ManualRunIdentity,
} from "./manual/provider.js";

/** What Run now can answer for a viewer: dispatch's own reasons, plus a mail check the page does first. */
export type RunNowEligibility =
  | (ManualRunEligibility & { form?: RunNowForm })
  | { eligible: false; reason: "unverified_email" };

export interface RunNowTarget {
  triggers: readonly CompiledTrigger[];
  /**
   * The name manual dispatch matches: the one manual trigger the active configuration compiled.
   * A workflow renamed when projects were merged keeps its original compiled name, so the page
   * name cannot stand in for it. Undefined when the configuration has none or has several.
   */
  name: string | undefined;
  /** The inputs' names as the author declared them: the stored configuration does not keep order. */
  inputOrder: readonly string[];
}

export async function readRunNowTarget(
  database: Database,
  trigger: OrganizationTriggerRecord,
): Promise<RunNowTarget | undefined> {
  const revision = await database.findActiveProjectConfiguration(trigger.runtimeProjectId);
  if (revision === undefined) return undefined;
  let triggers: readonly CompiledTrigger[];
  try {
    triggers = parseProjectConfiguration(revision).triggers;
  } catch {
    return undefined;
  }
  const manual = triggers.filter(({ on }) => on === "manual.run");
  const name = manual.length === 1 ? manual[0]?.name : undefined;
  return { triggers, name, inputOrder: await declaredInputOrder(database, trigger) };
}

async function declaredInputOrder(
  database: Database,
  trigger: OrganizationTriggerRecord,
): Promise<string[]> {
  const revision = await database.findOrganizationTriggerRevision(
    trigger.id,
    trigger.activeRevisionId,
  );
  if (revision === undefined) return [];
  try {
    return Object.keys(compileTriggerDocument(revision.yaml).authored.inputs ?? {});
  } catch {
    // A preserved legacy workflow has no trigger document to read an order from.
    return [];
  }
}

/** Null when this Hub cannot tell, so the page keeps what it knows from the document. */
export function runNowEligibility(
  target: RunNowTarget | undefined,
  identity: ManualRunIdentity,
): (ManualRunEligibility & { form?: RunNowForm }) | null {
  if (target === undefined) return null;
  if (target.name === undefined) return { eligible: false, reason: "trigger_not_found" };
  const answer = manualRunEligibility(target.triggers, { trigger: target.name, identity });
  const form = runNowForm(target);
  if (form === undefined) return answer;
  // These two answer for a run with no input, and the form can send some.
  const satisfiable =
    answer.eligible ||
    answer.reason === "invalid_input" ||
    answer.reason === "trigger_filters_rejected";
  return satisfiable ? { eligible: true, form } : answer;
}

/** Undefined for a trigger that declares no inputs: Run now starts it at once. */
function runNowForm({ triggers, name, inputOrder }: RunNowTarget): RunNowForm | undefined {
  const trigger = triggers.find((candidate) => candidate.name === name);
  if (trigger === undefined || Object.keys(trigger.inputs).length === 0) return undefined;
  const inputs = Object.entries(trigger.inputs).map(([inputName, definition]) => {
    const input: RunNowInput = {
      name: inputName,
      type: definition.type,
      required: definition.required,
    };
    if (definition.default !== undefined && definition.default !== null) {
      input.default = definition.default;
    }
    if (definition.choices !== undefined) {
      input.choices = definition.choices.filter((choice) => choice !== null);
    }
    return input;
  });
  inputs.sort((a, b) => inputOrder.indexOf(a.name) - inputOrder.indexOf(b.name));
  // An input named `message` is sent as the prompt already.
  const prompt = !("message" in trigger.inputs) && readsPrompt([trigger.steps, trigger.values]);
  return { inputs, prompt };
}

const PROMPT_EXPRESSION = /\$\{\{(?:(?!\}\}).)*\bpaseo\.prompt\b/su;

/** Looks through templates as written and conditions as parsed. */
function readsPrompt(value: unknown): boolean {
  if (typeof value === "string") return PROMPT_EXPRESSION.test(value);
  if (Array.isArray(value)) return value.some(readsPrompt);
  if (typeof value !== "object" || value === null) return false;
  if ("namespace" in value && value.namespace === "paseo" && "path" in value) {
    if (value.path === "prompt") return true;
  }
  return Object.values(value).some(readsPrompt);
}
