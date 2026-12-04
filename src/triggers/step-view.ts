import { parseTriggerDocument } from "./configuration/document.js";
import { isScriptStep, type TriggerStep } from "./configuration/schema.js";
import { normalizeSteps } from "./configuration/steps.js";

export interface TriggerStepView {
  id: string;
  kind: "agent" | "script";
  /** The step's `if` expression as written. Null when it always runs, or when detail is off. */
  condition: string | null;
  /** The agent that runs the step. Null for a script. */
  agent: string | null;
  /** The prompt of an agent step, or the script text of a script step. Null when detail is off. */
  text: string | null;
}

export type TriggerStepsView =
  | { status: "ready"; daemon: string; cwd: string; steps: TriggerStepView[] }
  | { status: "unavailable" };

/**
 * The steps of a stored trigger document, in order, from the same normalizer the compiler uses.
 * A document that does not parse (an older multi-step trigger kept as written) has no steps view.
 * Prompts, scripts and conditions are authored text and may hold anything the author pasted, so
 * they are included only when `detail` is true, for a reader who can manage the trigger.
 */
export function triggerStepsView(yaml: string, { detail }: { detail: boolean }): TriggerStepsView {
  try {
    const { target, steps } = normalizeSteps(parseTriggerDocument(yaml));
    return {
      status: "ready",
      daemon: target.daemon,
      cwd: target.cwd,
      steps: steps.map((step) => stepView(step, detail)),
    };
  } catch {
    return { status: "unavailable" };
  }
}

function stepView(step: TriggerStep, detail: boolean): TriggerStepView {
  const condition = detail ? (step.if ?? null) : null;
  if (isScriptStep(step)) {
    return {
      id: step.id,
      kind: "script",
      condition,
      agent: null,
      text: detail ? step.script : null,
    };
  }
  return {
    id: step.id,
    kind: "agent",
    condition,
    agent: agentLabel(step.agent),
    text: detail ? step.prompt : null,
  };
}

function agentLabel(agent: Extract<TriggerStep, { prompt: string }>["agent"]): string {
  if ("choices" in agent) return "Chosen when the run starts";
  return agent.model === undefined ? agent.provider : `${agent.provider}/${agent.model}`;
}
