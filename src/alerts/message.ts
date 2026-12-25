export type AlertKind =
  | "run_failed"
  | "run_timed_out"
  | "run_needs_permission"
  | "run_needs_approval"
  | "daemon_offline";

export interface AlertSubject {
  kind: AlertKind;
  /** The run for a run alert, the daemon for a daemon alert. */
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
};

const MAX_DETAIL_LENGTH = 1_200;

function shortened(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

export function alertMessage(subject: AlertSubject, baseUrl: string | undefined): AlertMessage {
  const path =
    subject.kind === "daemon_offline"
      ? `/o/${subject.organizationSlug}/daemons`
      : `/o/${subject.organizationSlug}/activity/${subject.subjectId}`;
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
