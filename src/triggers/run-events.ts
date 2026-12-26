import type { RunConcurrencyNote } from "./run-queue.js";
import { z } from "zod";
import type { RepeatRange } from "../config/repeat.js";
import { TIMELINE_KINDS } from "../run-timeline/store.js";
import type { ActivityRunDetail } from "../projects/activity-run-view.js";
import type { RunDaemonWait } from "./run-daemon-wait.js";
import type { RunStopDetails } from "./run-stop.js";
import type { ProgressMessageState, ProgressProviderName } from "../run-timeline/store.js";
import type { RunReplyRecord } from "../run-replies/store.js";
import type { HeldReply } from "../held-replies/store.js";

interface RunDaemonChoice {
  daemon: string;
  listed: readonly string[];
  unavailable: readonly string[];
}

export interface RunDetailSnapshot extends Omit<ActivityRunDetail, "steps"> {
  steps: (ActivityRunDetail["steps"][number] & { timelineStepId: string })[];
  timeline: RunEventPage;
  /** The ranges a repeated run goes over, once it has gone over one again. */
  repeats?: RepeatRange[];
  canStop?: boolean;
  /** The reader may answer this run's approvals. */
  canDecide?: boolean;
  /** Why this reader cannot run it again, known before asking. Script triggers only. */
  rerunBlocked?: { triggerId: string; reason: string };
  /** Set when a run without a message has no agent step either. */
  runsNoAgent?: true;
  /** Runs started by running this one again, newest first. */
  reruns?: { runId: string; createdAt: string }[];
  stopDetails?: RunStopDetails;
  /** The saved trigger version the run used. Managers only; absent once the trigger is deleted. */
  triggerVersion?: { triggerId: string; version: number };
  /** For a test run with replies held: what it would have sent, oldest first. */
  held?: { kind: HeldReply["kind"]; destination: string; body: string; createdAt: string }[];
  daemonWait?: RunDaemonWait;
  /** What the trigger's concurrency limit has to do with where this run is. */
  concurrency?: RunConcurrencyNote;
  /** Present when the trigger lists several daemons: where its latest agent step ran. */
  daemonChoice?: RunDaemonChoice;
  progressMessagesEnabled: boolean;
  progressUnavailable?: boolean;
  reply?: Pick<RunReplyRecord, "state" | "failure">;
  progress: {
    state: ProgressMessageState;
    provider: ProgressProviderName;
    failure: string | null;
  } | null;
}

export const runEventSchema = z.object({
  seq: z.number().int().positive(),
  kind: z.enum(TIMELINE_KINDS),
  at: z.iso.datetime(),
  stepId: z.string(),
  data: z.record(z.string(), z.json()),
});
export type RunEvent = z.infer<typeof runEventSchema>;
export const runEventStatusSchema = z.object({
  status: z.string(),
  sealedSeq: z.number().int().nonnegative().nullable(),
  stepRowsOmitted: z.number().int().nonnegative(),
  origin: z.enum(["captured", "derived"]).nullable().optional(),
});
export interface RunEventPage {
  events: RunEvent[];
  status: string;
  sealedSeq: number | null;
  stepRowsOmitted: number;
  origin: "captured" | "derived" | null;
  expired: boolean;
  timelineEnabled: boolean;
  timelineUnavailable: boolean;
  streamEnabled: boolean;
  retentionDays: number;
  droppedCount: number;
}
export type RunConnection = "Live" | "Reconnecting" | "Polling" | null;

export function timelineRead(lastSeq: number, sealedSeq: number | null): boolean {
  return sealedSeq !== null && lastSeq >= sealedSeq;
}

export function mergeRunEvents(
  current: readonly RunEvent[],
  incoming: readonly RunEvent[],
): RunEvent[] {
  const rows = new Map(current.map((row) => [row.seq, row]));
  for (const row of incoming) if (!rows.has(row.seq)) rows.set(row.seq, row);
  return [...rows.values()].sort((left, right) => left.seq - right.seq);
}
