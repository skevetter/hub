import type { ActivityRunDetail } from "../projects/activity-run-view.js";
import { explainFailure, type ExplainedTrigger } from "../run-timeline/explain.js";
import { memberFailureText } from "../run-timeline/member-redaction.js";
import { REPEAT_EXHAUSTED_REASON } from "../workflows/repeat.js";

type Step = ActivityRunDetail["steps"][number];

const MEMBER_EXHAUSTED = memberFailureText(REPEAT_EXHAUSTED_REASON);

interface Explaining {
  trigger: ExplainedTrigger | undefined;
  forMember: boolean;
}

/**
 * Puts plain words beside each failure reason of a run. A reader who cannot manage triggers keeps
 * the fixed sentences they were given, except for the number of passes, which is not authored.
 */
export function explainRun(detail: ActivityRunDetail, { trigger, forMember }: Explaining): void {
  const passes = Math.max(1, ...detail.steps.map((step) => step.iteration ?? 1));
  const explain = (reason: string, step: Step | undefined) => {
    const compiled = step === undefined ? undefined : trigger?.steps[step.ordinal];
    return explainFailure(reason, {
      trigger,
      step: compiled?.id === step?.stepId ? compiled : undefined,
      stepId: step?.stepId,
      output: step?.output,
      passes,
    });
  };
  if (!forMember) explainSteps([...(detail.earlierSteps ?? []), ...detail.steps], explain);
  const { run } = detail;
  const reason = runReason(run, forMember);
  if (reason === undefined) return;
  const failed = detail.steps.findLast((step) => step.failureReason === run.failureReason);
  const failure = explain(reason, failed);
  if (failure !== undefined) run.failure = failure;
}

function explainSteps(
  steps: readonly Step[],
  explain: (reason: string, step: Step) => Step["failure"],
): void {
  for (const step of steps) {
    if (step.failureReason === null) continue;
    const failure = explain(step.failureReason, step);
    if (failure !== undefined) step.failure = failure;
  }
}

/** The stored reason to explain for the run, when the reader may have it explained. */
function runReason(
  { outcome, failureReason }: ActivityRunDetail["run"],
  forMember: boolean,
): string | undefined {
  if (outcome !== "accepted" || failureReason === null) return undefined;
  if (!forMember) return failureReason;
  return failureReason === MEMBER_EXHAUSTED ? REPEAT_EXHAUSTED_REASON : undefined;
}
