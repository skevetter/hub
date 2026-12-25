export type AlertKind =
  | "run_failed"
  | "run_timed_out"
  | "run_needs_permission"
  | "run_needs_approval"
  | "daemon_offline"
  | "trigger_paused"
  | "trigger_limit_reached";

export interface AlertSubject {
  kind: AlertKind;
  /** The run for a run alert, the daemon for a daemon alert, else the trigger. */
  subjectId: string;
  /** The trigger name, or the daemon slug. */
  name: string;
  organizationSlug: string;
  organizationName: string;
  /** What a waiting approval asks, when it has a message. */
  detail?: string;
}

export interface AlertMessage {
  text: string;
  url: string | undefined;
}

const SENTENCES: Record<AlertKind, (name: string) => string> = {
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

function subjectPath({ kind, subjectId }: AlertSubject): string {
  if (kind === "daemon_offline") return "daemons";
  if (kind === "trigger_paused" || kind === "trigger_limit_reached") {
    return `triggers/${subjectId}`;
  }
  return `activity/${subjectId}`;
}

export function alertMessage(subject: AlertSubject, baseUrl: string | undefined): AlertMessage {
  const path = `/o/${subject.organizationSlug}/${subjectPath(subject)}`;
  const sentence = `${SENTENCES[subject.kind](subject.name)} (${subject.organizationName})`;
  return {
    // Discord takes 2,000 characters in all, the link included.
    text:
      subject.detail === undefined
        ? sentence
        : `${sentence}\n${shortened(subject.detail, MAX_DETAIL_LENGTH)}`,
    url: baseUrl === undefined ? undefined : new URL(path, baseUrl).href,
  };
}
