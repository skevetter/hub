/** Every conclusion GitHub gives a completed workflow run. */
export const WORKFLOW_CONCLUSIONS = [
  "success",
  "failure",
  "timed_out",
  "startup_failure",
  "cancelled",
  "skipped",
  "neutral",
  "action_required",
  "stale",
] as const;

/** The conclusions that mean the code did not pass, which the loop guard counts. */
export const FAILED_WORKFLOW_CONCLUSIONS = ["failure", "timed_out", "startup_failure"] as const;

export function isFailedConclusion(conclusion: string | null): conclusion is string {
  return FAILED_WORKFLOW_CONCLUSIONS.some((failed) => failed === conclusion);
}
