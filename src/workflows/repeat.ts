import { repeatRanges } from "../config/repeat.js";
import type { CompiledRepeat } from "../config/repeat.js";
import type { WorkflowStepRunRecord } from "../db/types.js";
import { evaluateExpression, truthy, type ExpressionContext } from "./expression.js";
import type { RepeatStore } from "./repeat-store.js";

export const REPEAT_EXHAUSTED_REASON = "repeat_exhausted";

interface RepeatingTrigger {
  steps: readonly { id: string; repeat?: CompiledRepeat | undefined }[];
}

/** The last step of a finished pass whose `while` has not been answered. */
export function undecidedRepeat(
  trigger: RepeatingTrigger,
  steps: readonly WorkflowStepRunRecord[],
): { stepRun: WorkflowStepRunRecord; repeat: CompiledRepeat } | undefined {
  for (const stepRun of steps) {
    const repeat = trigger.steps[stepRun.ordinal]?.repeat;
    const finished = stepRun.status === "succeeded" || stepRun.status === "skipped";
    if (repeat !== undefined && finished && !stepRun.repeatDecided) return { stepRun, repeat };
  }
  return undefined;
}

export type RepeatOutcome = "decided" | "exhausted";

/** Answers one `while`: either starts the next pass, settles the range, or finds it out of passes. */
export async function decideRepeat(input: {
  store: RepeatStore;
  trigger: RepeatingTrigger;
  stepRun: WorkflowStepRunRecord;
  repeat: CompiledRepeat;
  context: ExpressionContext;
}): Promise<RepeatOutcome> {
  const { store, trigger, stepRun, repeat, context } = input;
  if (!truthy(evaluateExpression(repeat.while, context))) {
    await store.markDecided(stepRun.id);
    return "decided";
  }
  if (stepRun.iteration >= repeat.max) {
    if (repeat.onExhausted === "fail") return "exhausted";
    await store.markDecided(stepRun.id);
    return "decided";
  }
  const range = repeatRanges(trigger.steps).find(({ to }) => to === stepRun.ordinal);
  if (range === undefined) throw new Error(`repeat range missing for ${stepRun.stepId}`);
  await store.startPass({
    triggerRunId: stepRun.triggerRunId,
    fromOrdinal: range.from,
    toOrdinal: range.to,
    iteration: stepRun.iteration,
  });
  return "decided";
}

/** What each step of the current pass wrote the pass before, for `previous()`. */
export function previousPass(
  steps: readonly WorkflowStepRunRecord[],
  history: readonly WorkflowStepRunRecord[],
): NonNullable<ExpressionContext["previous"]> {
  const iterations = new Map(steps.map((step) => [step.stepId, step.iteration]));
  return Object.fromEntries(
    history
      .filter((row) => row.iteration === (iterations.get(row.stepId) ?? 0) - 1)
      .map((row) => [row.stepId, { status: row.status, output: row.output }]),
  );
}
