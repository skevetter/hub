import { useEffect, useRef } from "react";
import type { RunDetailSnapshot } from "./run-events.js";
import { pollRunDetail } from "./run-event-subscription.js";

/** How long an open page keeps reading a finished run for its agents' final figures. */
const WAIT_MS = 2 * 60_000;
/** Wider than the wait, so a reader's clock that runs a little fast still waits. */
const RECENT_MS = 10 * 60_000;
const FINISHED = new Set(["succeeded", "failed", "timed_out", "canceled"]);

/**
 * An agent that reports its own finish ends the run before its turn ends, and the daemon says what
 * the turn cost only then. Nothing announces that, so only reading the run again shows it.
 */
export function awaitsLateUsage(
  run: { status: string; completedAt: string | null; hasAgent: boolean },
  now: number,
): boolean {
  if (!FINISHED.has(run.status) || !run.hasAgent) return false;
  return run.completedAt === null || now - Date.parse(run.completedAt) < RECENT_MS;
}

export function pollLateUsage(refresh: () => void) {
  const stop = pollRunDetail(refresh);
  const end = setTimeout(stop, WAIT_MS);
  return () => {
    stop();
    clearTimeout(end);
  };
}

export function useLateUsage(
  detail: Pick<RunDetailSnapshot, "run" | "steps">,
  status: string,
  refresh: () => void,
) {
  const { completedAt } = detail.run;
  const hasAgent = detail.steps.some((step) => step.isAgent);
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  });
  useEffect(() => {
    if (!awaitsLateUsage({ status, completedAt, hasAgent }, Date.now())) return undefined;
    return pollLateUsage(() => latest.current());
  }, [completedAt, hasAgent, status]);
}
