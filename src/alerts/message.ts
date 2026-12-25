import type { DailySummary } from "./summary.js";

export type EventKind =
  | "run_failed"
  | "run_timed_out"
  | "run_needs_permission"
  | "run_needs_approval"
  | "daemon_offline"
  | "trigger_paused"
  | "trigger_limit_reached";

export type AlertKind = EventKind | "daily_summary";

export interface EventSubject {
  kind: EventKind;
  /** The run for a run alert, the daemon for a daemon alert, else the trigger. */
  subjectId: string;
  /** The trigger name, or the daemon slug. */
  name: string;
  organizationSlug: string;
  organizationName: string;
  /** What a waiting approval asks, when it has a message. */
  detail?: string;
}

export interface SummarySubject {
  kind: "daily_summary";
  organizationSlug: string;
  organizationName: string;
  summary: DailySummary;
}

export type AlertSubject = EventSubject | SummarySubject;

export interface AlertMessage {
  text: string;
  url: string | undefined;
}

const SENTENCES: Record<EventKind, (name: string) => string> = {
  run_failed: (name) => `${name} did not finish: the run failed.`,
  run_timed_out: (name) => `${name} did not finish: the run timed out.`,
  run_needs_permission: (name) => `${name} is waiting for permission.`,
  run_needs_approval: (name) => `${name} is waiting for approval.`,
  daemon_offline: (name) => `Daemon ${name} is offline.`,
  trigger_paused: (name) => `${name} is paused: its runs kept not finishing.`,
  trigger_limit_reached: (name) => `${name} reached a daily limit and is not starting runs.`,
};

const MAX_DETAIL_LENGTH = 1_200;

function shortened(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function subjectPath({ kind, subjectId }: EventSubject): string {
  if (kind === "daemon_offline") return "daemons";
  if (kind === "trigger_paused" || kind === "trigger_limit_reached") {
    return `triggers/${subjectId}`;
  }
  return `activity/${subjectId}`;
}

export function alertMessage(subject: AlertSubject, baseUrl: string | undefined): AlertMessage {
  const link = (path: string) =>
    baseUrl === undefined
      ? undefined
      : new URL(`/o/${subject.organizationSlug}/${path}`, baseUrl).href;
  if (subject.kind === "daily_summary") {
    return {
      text: summaryText(subject.summary, subject.organizationName),
      url: link("activity"),
    };
  }
  const sentence = `${SENTENCES[subject.kind](subject.name)} (${subject.organizationName})`;
  return {
    // Discord takes 2,000 characters in all, the link included.
    text:
      subject.detail === undefined
        ? sentence
        : `${sentence}\n${shortened(subject.detail, MAX_DETAIL_LENGTH)}`,
    url: link(subjectPath(subject)),
  };
}

const MAX_SUMMARY_LENGTH = 1_700;
const MAX_NAMED = 5;
const MAX_TOP_SPEND = 2;
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function counted(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function listed(items: readonly string[], limit = MAX_NAMED): string {
  const rest = items.length - limit;
  return rest > 0
    ? `${items.slice(0, limit).join(", ")} and ${String(rest)} more`
    : items.join(", ");
}

function runsLine({ runs, testRuns, costUsd, runsWithoutCost }: DailySummary): string {
  const outcomes = [
    [runs.finished, "finished"],
    [runs.didNotFinish, "did not finish"],
    [runs.rejected, "rejected"],
    [runs.canceled, "canceled"],
    [runs.running, "still running"],
  ] as const;
  const sentences = [
    runs.total === 0
      ? "No runs."
      : `${counted(runs.total, "run")}: ${outcomes
          .filter(([count]) => count > 0)
          .map(([count, label]) => `${String(count)} ${label}`)
          .join(", ")}.`,
  ];
  if (testRuns > 0) sentences.push(`${counted(testRuns, "test run")}.`);
  if (runs.total + testRuns > 0) {
    const missing =
      runsWithoutCost === 0 ? "" : ` (${counted(runsWithoutCost, "run")} reported no cost)`;
    sentences.push(`${dollars.format(costUsd)}${missing}.`);
  }
  return sentences.join(" ");
}

function needsYou({ approvalsWaiting, pausedTriggers }: DailySummary): string | undefined {
  const parts: string[] = [];
  if (approvalsWaiting > 0) parts.push(`${counted(approvalsWaiting, "approval")} waiting`);
  if (pausedTriggers.length > 0) {
    const names = listed(pausedTriggers);
    parts.push(`${counted(pausedTriggers.length, "trigger")} paused (${names})`);
  }
  return parts.length === 0 ? undefined : `Needs you: ${parts.join(", ")}`;
}

/** `offlineSince` is measured against when the message is sent. */
function offlineFor(offlineSince: string | null, now: Date): string {
  if (offlineSince === null) return "offline";
  const minutes = Math.max(1, Math.round((now.getTime() - Date.parse(offlineSince)) / 60_000));
  if (minutes < 60) return `offline ${String(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `offline ${String(hours)}h` : `offline ${String(Math.floor(hours / 24))}d`;
}

export function summaryText(
  summary: DailySummary,
  organizationName: string,
  now = new Date(),
): string {
  const lines = [`Paseo Hub, last 24 hours (${organizationName})`, runsLine(summary)];
  if (summary.didNotFinish.length > 0) {
    const names = summary.didNotFinish.map((item) => `${item.trigger} (${String(item.runs)})`);
    lines.push(`Did not finish: ${listed(names)}`);
  }
  const attention = needsYou(summary);
  if (attention !== undefined) lines.push(attention);
  if (summary.daemons.length > 0) {
    const daemons = summary.daemons.map(
      (daemon) =>
        `${daemon.name} ${daemon.online ? "online" : offlineFor(daemon.offlineSince, now)}`,
    );
    lines.push(`Daemons: ${listed(daemons, 8)}`);
  }
  if (summary.topSpend.length > 0) {
    const spenders = summary.topSpend
      .slice(0, MAX_TOP_SPEND)
      .map(
        (item) => `${item.trigger} ${dollars.format(item.costUsd)} (${counted(item.runs, "run")})`,
      );
    lines.push(`Top spend: ${spenders.join(", ")}`);
  }
  return shortened(lines.join("\n"), MAX_SUMMARY_LENGTH);
}
