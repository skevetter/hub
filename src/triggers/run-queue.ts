import { SKIPPED_REJECTION_CODE } from "./invocation.js";

/** A run its trigger's concurrency limit is holding back. Its status stays `running`. */
export function isQueuedRun(run: {
  status: string;
  concurrencyGroup?: string | null | undefined;
  concurrencyStartedAt?: Date | null | undefined;
}): boolean {
  return run.status === "running" && run.concurrencyGroup != null && !run.concurrencyStartedAt;
}

/** Recorded and never started, because its trigger was busy and asks for that to be skipped. */
export function isSkippedRun(run: { rejection?: { code: string } | null | undefined }): boolean {
  return run.rejection?.code === SKIPPED_REJECTION_CODE;
}

/** How a view carries a run which reads differently from its status: waiting, or skipped. */
export function listFlags(
  run: Parameters<typeof isQueuedRun>[0] & Parameters<typeof isSkippedRun>[0],
): { queued?: true; skipped?: true } {
  if (isSkippedRun(run)) return { skipped: true };
  return isQueuedRun(run) ? { queued: true } : {};
}

/** Why a run page has something to say about the trigger's concurrency limit. */
export type RunConcurrencyNote =
  | { state: "waiting"; ahead: number }
  | { state: "replaced"; byRunId: string }
  | { state: "timed_out_waiting" }
  | { state: "canceled_by_trigger"; cause: "turned_off" | "deleted" }
  | { state: "skipped"; holderRunId: string };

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
  rejection?: { code: string; runId?: string } | null | undefined;
}

function skippedNote(run: LimitedRun): RunConcurrencyNote | undefined {
  const holderRunId = isSkippedRun(run) ? run.rejection?.runId : undefined;
  return holderRunId === undefined ? undefined : { state: "skipped", holderRunId };
}

export async function readRunConcurrencyNote(
  store: { countAhead(runId: string): Promise<number> },
  run: LimitedRun,
): Promise<RunConcurrencyNote | undefined> {
  const skipped = skippedNote(run);
  if (skipped !== undefined) return skipped;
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
