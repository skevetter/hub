import type { ReactNode } from "react";
import { PageAlert } from "../components/app/page-alert.js";
import type { RunConcurrencyNote } from "./run-queue.js";

/** The note is as of the last read; the status is live and can have moved past it. */
export function isWaiting(note: RunConcurrencyNote | undefined, status: string): boolean {
  return note?.state === "waiting" && status === "running";
}

/** Why this run waited or was canceled before it started, or `children` when it did neither. */
export function ConcurrencyNotice({
  note,
  status,
  linkClassName,
  activityHref,
  children,
}: {
  note: RunConcurrencyNote | undefined;
  status: string;
  linkClassName: string;
  /** The organization's activity page, which a run's own page sits under. */
  activityHref: string;
  children: ReactNode;
}) {
  if (note?.state === "waiting" && status === "running") {
    return (
      <PageAlert role="status" tone="neutral" title={waitingTitle(note.ahead)}>
        This trigger limits how many of its runs go at once. Time spent waiting counts toward the
        run&apos;s time limit.
      </PageAlert>
    );
  }
  if (note?.state === "timed_out_waiting") {
    return (
      <PageAlert role="status" tone="neutral" title="Timed out waiting for earlier runs">
        No step started before the run&apos;s time limit.
      </PageAlert>
    );
  }
  if (note?.state === "skipped") {
    return <Skipped {...{ linkClassName, activityHref }} holderRunId={note.holderRunId} />;
  }
  if (status !== "canceled") return children;
  return <CanceledNotice {...{ note, linkClassName, activityHref }}>{children}</CanceledNotice>;
}

function CanceledNotice({
  note,
  linkClassName,
  activityHref,
  children,
}: {
  note: RunConcurrencyNote | undefined;
  linkClassName: string;
  activityHref: string;
  children: ReactNode;
}) {
  if (note?.state === "canceled_by_trigger") return <CanceledByTrigger cause={note.cause} />;
  if (note?.state === "replaced") {
    return <Replaced {...{ linkClassName, activityHref }} byRunId={note.byRunId} />;
  }
  return children;
}

const CANCELED_TITLES = {
  turned_off: "Canceled because the trigger was turned off",
  deleted: "Canceled because the trigger was deleted",
} as const;

function CanceledByTrigger({ cause }: { cause: keyof typeof CANCELED_TITLES }) {
  return (
    <PageAlert role="status" tone="neutral" title={CANCELED_TITLES[cause]}>
      The run had not started, so none of its steps ran.
    </PageAlert>
  );
}

function Replaced({
  byRunId,
  linkClassName,
  activityHref,
}: {
  byRunId: string;
  linkClassName: string;
  activityHref: string;
}) {
  return (
    <PageAlert role="status" tone="neutral" title="Replaced by a newer run">
      <a className={linkClassName} href={`${activityHref}/${encodeURIComponent(byRunId)}`}>
        Open the run that replaced it
      </a>
    </PageAlert>
  );
}

function Skipped({
  holderRunId,
  linkClassName,
  activityHref,
}: {
  holderRunId: string;
  linkClassName: string;
  activityHref: string;
}) {
  return (
    <PageAlert role="status" tone="neutral" title="Skipped because the trigger was busy">
      Nothing ran.{" "}
      <a className={linkClassName} href={`${activityHref}/${encodeURIComponent(holderRunId)}`}>
        Open the run which was in the way
      </a>
    </PageAlert>
  );
}

function waitingTitle(ahead: number): string {
  if (ahead === 0) return "Waiting to start";
  return `Waiting for ${String(ahead)} earlier ${ahead === 1 ? "run" : "runs"}`;
}
