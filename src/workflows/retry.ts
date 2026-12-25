import { retryDelayMs, type CompiledRetry } from "../config/retry.js";
import type { WorkflowStepRunRecord } from "../db/types.js";

/** When a later attempt may start: a delay after the attempt before it failed. */
export function retryDueAt(
  retry: CompiledRetry,
  attempt: WorkflowStepRunRecord,
  history: readonly WorkflowStepRunRecord[],
): Date | undefined {
  const failed = history.find(
    (row) =>
      row.ordinal === attempt.ordinal &&
      row.iteration === attempt.iteration &&
      row.attempt === attempt.attempt - 1,
  );
  if (failed?.completedAt == null) return undefined;
  return new Date(failed.completedAt.getTime() + retryDelayMs(retry, failed.attempt));
}

/** Whether the run has been announced as started: a later attempt or pass has nothing else to show it. */
export function runHasStarted(steps: readonly WorkflowStepRunRecord[]): boolean {
  return steps.some((step) => step.startedAt !== null || step.attempt > 1 || step.iteration > 1);
}
