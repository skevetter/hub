/** A run its trigger's concurrency limit is holding back. Its status stays `running`. */
export function isQueuedRun(run: {
  status: string;
  concurrencyGroup?: string | null | undefined;
  concurrencyStartedAt?: Date | null | undefined;
}): boolean {
  return run.status === "running" && run.concurrencyGroup != null && !run.concurrencyStartedAt;
}

/** The flag as a view carries it: present only for a waiting run. */
export function queuedFlag(run: Parameters<typeof isQueuedRun>[0]): { queued?: true } {
  return isQueuedRun(run) ? { queued: true } : {};
}

/** Why a run page has something to say about the trigger's concurrency limit. */
export type RunConcurrencyNote =
  | { state: "waiting"; ahead: number }
  | { state: "replaced"; byRunId: string }
  | { state: "timed_out_waiting" }
  | { state: "canceled_by_trigger"; cause: "turned_off" | "deleted" };

/** The failure reason of a run canceled before it started, because its trigger went away. */
export const TRIGGER_CANCEL_REASONS = {
  turnedOff: "trigger_turned_off",
  deleted: "trigger_deleted",
} as const;

interface LimitedRun {
  id: string;
  status: string;
  concurrencyGroup?: string | null | undefined;
  concurrencyStartedAt?: Date | null | undefined;
  supersededByRunId?: string | null | undefined;
  failureReason?: string | null | undefined;
}

export async function readRunConcurrencyNote(
  store: { countAhead(runId: string): Promise<number> },
  run: LimitedRun,
): Promise<RunConcurrencyNote | undefined> {
  if (run.supersededByRunId != null) return { state: "replaced", byRunId: run.supersededByRunId };
  if (run.failureReason === TRIGGER_CANCEL_REASONS.turnedOff) {
    return { state: "canceled_by_trigger", cause: "turned_off" };
  }
  if (run.failureReason === TRIGGER_CANCEL_REASONS.deleted) {
    return { state: "canceled_by_trigger", cause: "deleted" };
  }
  if (isQueuedRun(run)) return { state: "waiting", ahead: await store.countAhead(run.id) };
  const waited = run.concurrencyGroup != null && !run.concurrencyStartedAt;
  return waited && run.status === "timed_out" ? { state: "timed_out_waiting" } : undefined;
}
