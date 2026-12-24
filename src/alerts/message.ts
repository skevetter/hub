export type AlertKind = "run_failed" | "run_timed_out" | "run_needs_permission" | "daemon_offline";

export interface AlertSubject {
  kind: AlertKind;
  /** The run for a run alert, the daemon for a daemon alert. */
  subjectId: string;
  /** The trigger name, or the daemon slug. */
  name: string;
  organizationSlug: string;
  organizationName: string;
}

export interface AlertMessage {
  text: string;
  url: string | undefined;
}

const SENTENCES: Record<AlertKind, (name: string) => string> = {
  run_failed: (name) => `${name} did not finish: the run failed.`,
  run_timed_out: (name) => `${name} did not finish: the run timed out.`,
  run_needs_permission: (name) => `${name} is waiting for permission.`,
  daemon_offline: (name) => `Daemon ${name} is offline.`,
};

export function alertMessage(subject: AlertSubject, baseUrl: string | undefined): AlertMessage {
  const path =
    subject.kind === "daemon_offline"
      ? `/o/${subject.organizationSlug}/daemons`
      : `/o/${subject.organizationSlug}/activity/${subject.subjectId}`;
  return {
    text: `${SENTENCES[subject.kind](subject.name)} (${subject.organizationName})`,
    url: baseUrl === undefined ? undefined : new URL(path, baseUrl).href,
  };
}
