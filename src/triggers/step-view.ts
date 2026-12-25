import { literalPathReader } from "./configuration/describe.js";
import { parseTriggerDocument } from "./configuration/document.js";
import { isRequestStep, isScriptStep, type TriggerStep } from "./configuration/schema.js";
import { normalizeSteps, targetDaemonLabel } from "./configuration/steps.js";

export interface TriggerStepView {
  id: string;
  kind: "agent" | "script" | "request";
  /** The step's `if` expression as written. Null when it always runs, or when detail is off. */
  condition: string | null;
  /** The agent that runs the step. Null for a script. */
  agent: string | null;
  /** The prompt, the script, or the request's method and URL. Null when detail is off. */
  text: string | null;
}

export type TriggerStepsView =
  | {
      status: "ready";
      daemon: string;
      cwd: string;
      steps: TriggerStepView[];
      /** Set when the reader asked for, or may only see, the view without authored text. */
      redacted?: true;
    }
  | { status: "unavailable" };

export const SHARED_DAEMON_LABEL = "Configured daemon";
export const SHARED_DIRECTORY_LABEL = "Configured directory";
const SHARED_AGENT_LABEL = "Configured agent";
const SHARED_STEP_LABEL = "Configured step";

type Literal = (path: readonly (string | number)[]) => boolean;

/**
 * The steps of a stored trigger document, in order, from the same normalizer the compiler uses.
 * A document that does not parse (an older multi-step trigger kept as written) has no steps view.
 * Prompts, scripts and conditions are authored text and may hold anything the author pasted, so
 * they are included only when `detail` is true, for a reader who can manage the trigger. Without
 * it, a daemon, directory, step id or agent that the document shares through a YAML anchor is
 * replaced by a generic label, since the anchor may also feed an environment value or a prompt.
 */
export function triggerStepsView(yaml: string, { detail }: { detail: boolean }): TriggerStepsView {
  try {
    const { target, steps, shorthand } = normalizeSteps(parseTriggerDocument(yaml));
    const literal: Literal = detail ? () => true : (literalPathReader(yaml) ?? (() => false));
    const run = shorthand ? ["run"] : [];
    return {
      status: "ready",
      daemon: literal([...run, "target", "daemon"])
        ? targetDaemonLabel(target)
        : SHARED_DAEMON_LABEL,
      cwd: literal([...run, "target", "cwd"]) ? target.cwd : SHARED_DIRECTORY_LABEL,
      steps: steps.map((step, index) =>
        stepView(step, { detail, literal, path: shorthand ? ["run"] : ["steps", index] }),
      ),
    };
  } catch {
    return { status: "unavailable" };
  }
}

interface StepViewOptions {
  detail: boolean;
  literal: Literal;
  path: readonly (string | number)[];
}

function stepView(step: TriggerStep, { detail, literal, path }: StepViewOptions): TriggerStepView {
  const condition = detail ? (step.if ?? null) : null;
  // A one-step `run` has no id of its own to share.
  const id = path[0] === "run" || literal([...path, "id"]) ? step.id : SHARED_STEP_LABEL;
  if (isScriptStep(step)) {
    return { id, kind: "script", condition, agent: null, text: detail ? step.script : null };
  }
  if (isRequestStep(step)) {
    // Headers and body are left out: they may hold a pasted credential.
    const text = detail ? `${step.request.method} ${step.request.url}` : null;
    return { id, kind: "request", condition, agent: null, text };
  }
  return {
    id,
    kind: "agent",
    condition,
    agent: agentLabel(step.agent, (field) => literal([...path, "agent", field])),
    text: detail ? step.prompt : null,
  };
}

function agentLabel(
  agent: Extract<TriggerStep, { prompt: string }>["agent"],
  literal: (field: "provider" | "model") => boolean,
): string {
  if ("choices" in agent) return "Chosen when the run starts";
  if (!literal("provider")) return SHARED_AGENT_LABEL;
  if (agent.model === undefined || !literal("model")) return agent.provider;
  return `${agent.provider}/${agent.model}`;
}
