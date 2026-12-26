/** Red for needs a person, ultramarine for live, ink for done, grey for off. */
export type StateTone = "attention" | "live" | "done" | "off";

/** The pill's tones. They alias the state inks until every pill is retired. */
export type StatusTone = "live" | "success" | "warning" | "danger" | "neutral";

/** What a person reads and the ink it takes. Every pill, block and sentence about a state reads this. */
export interface StateView {
  label: string;
  tone: StateTone;
}

export type ConnectionState =
  | "connected"
  | "notConfigured"
  | "disconnected"
  | "requiresReauthorization"
  | "suspended";
export type DaemonState = "connected" | "offline" | "revoked";
export type SessionState =
  | "starting"
  | "running"
  | "idle"
  | "waiting_permission"
  | "stopping"
  | "failed"
  | "closed";

/**
 * A machine status as a sentence: `in_progress` reads "In progress". One home for the three
 * casing strategies the dashboard grew, none of which agreed on what a two-word status looked like.
 */
export function statusLabel(value: string): string {
  const words = value.replaceAll(/[_-]+/gu, " ").trim().toLowerCase();
  if (words === "") return "";
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const RUN: ReadonlyMap<string, StateView> = new Map([
  ["running", { label: "Running", tone: "live" }],
  ["succeeded", { label: "Succeeded", tone: "done" }],
  ["failed", { label: "Failed", tone: "attention" }],
  ["timed_out", { label: "Timed out", tone: "attention" }],
  ["canceled", { label: "Canceled", tone: "off" }],
  ["rejected", { label: "Rejected", tone: "attention" }],
  ["dropped", { label: "Dropped", tone: "attention" }],
]);

const NEEDS_AUTHORIZATION: StateView = {
  label: "Needs authorization",
  tone: "attention",
};
const NOT_SET_UP: StateView = { label: "Not set up", tone: "off" };
const CONNECTION: Record<ConnectionState, StateView> = {
  connected: { label: "Connected", tone: "done" },
  notConfigured: NOT_SET_UP,
  disconnected: NOT_SET_UP,
  requiresReauthorization: NEEDS_AUTHORIZATION,
  suspended: NEEDS_AUTHORIZATION,
};

/** Ended on purpose. Nothing is left for a person to do. */
const REVOKED: StateView = { label: "Revoked", tone: "off" };

const DAEMON: Record<DaemonState, StateView> = {
  connected: { label: "Connected", tone: "done" },
  offline: { label: "Offline", tone: "off" },
  revoked: REVOKED,
};

const SESSION: Record<SessionState, StateView> = {
  starting: { label: "Starting", tone: "live" },
  running: { label: "Running", tone: "live" },
  idle: { label: "Idle", tone: "off" },
  waiting_permission: { label: "Waiting for approval", tone: "attention" },
  stopping: { label: "Stopping", tone: "live" },
  failed: { label: "Failed", tone: "attention" },
  closed: { label: "Closed", tone: "off" },
};

const STOPPED: StateView = { label: "Stopped", tone: "off" };

/** The exact status of one run step, or of a run beside its list word. An unknown status reads as off, in sentence case. */
export function runState(status: string): StateView {
  return RUN.get(status) ?? { label: statusLabel(status), tone: "off" };
}

/** A run step that is holding for a person, or for time. */
export function waitStepState(wait: "approval" | "delay" | "github_checks"): StateView {
  if (wait === "approval") return { label: "Waiting for approval", tone: "attention" };
  return {
    label: wait === "delay" ? "Waiting" : "Waiting for CI",
    tone: "live",
  };
}

const DID_NOT_FINISH: StateView = {
  label: "Did not finish",
  tone: "attention",
};

/** Accepted, and waiting for its trigger's concurrency limit to make room. */
const QUEUED: StateView = { label: "Queued", tone: "off" };

/** Turned away because its trigger was busy. Nothing is left for a person to do. */
const SKIPPED: StateView = { label: "Skipped", tone: "off" };

/** A run wherever it shows one status: failed and timed out read as Did not finish. */
export function runListState(status: string, queued = false, skipped = false): StateView {
  if (queued) return QUEUED;
  if (skipped) return SKIPPED;
  return status === "failed" || status === "timed_out" ? DID_NOT_FINISH : runState(status);
}

export function connectionState(status: ConnectionState): StateView {
  return CONNECTION[status];
}

export function daemonState(status: DaemonState): StateView {
  return DAEMON[status];
}

export function sessionState(state: SessionState, reason?: string | null): StateView {
  return state === "idle" && reason === "stopped_by_person" ? STOPPED : SESSION[state];
}

/** An API key or a terminal login. */
export function credentialState(revoked: boolean): StateView {
  return revoked ? REVOKED : { label: "Active", tone: "done" };
}

/** A trigger or a session profile: on, or switched off. */
export function enabledState(enabled: boolean): StateView {
  return enabled ? { label: "Enabled", tone: "done" } : { label: "Disabled", tone: "off" };
}

const PILL_TONE: Record<StateTone, StatusTone> = {
  attention: "danger",
  live: "live",
  done: "success",
  off: "neutral",
};

/** A pill outside a row still speaks the pill's tones; this is the one place that maps them. */
export function pillTone(tone: StateTone): StatusTone {
  return PILL_TONE[tone];
}
