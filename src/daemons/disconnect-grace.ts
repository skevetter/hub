const VARIABLE = "PASEO_HUB_DAEMON_DISCONNECT_GRACE_MINUTES";

export function readDaemonDisconnectGraceMs(
  environment: Readonly<Record<string, string | undefined>>,
): number {
  const raw = environment[VARIABLE]?.trim();
  if (raw === undefined || raw === "") return 15 * 60_000;
  const minutes = /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(minutes) || minutes > 60) {
    throw new Error(`${VARIABLE} must be 0 (off) or a whole number from 1 to 60, got "${raw}".`);
  }
  return minutes * 60_000;
}

/** A connected daemon refreshes its last-seen time at most this often. */
export const DAEMON_TOUCH_INTERVAL_MS = 30_000;
/** A connected presence row counts as another Hub machine's live socket while it is this fresh. */
export const DAEMON_PEER_FRESH_MS = 3 * 60_000;

/**
 * The earliest last-seen time that proves a peer Hub machine holds the daemon's socket. A row last
 * refreshed before this process started is left over from an earlier process, so it never counts:
 * a lone Hub that crashed or restarted must still expire the outage. Both inputs are wall-clock
 * milliseconds, because the database stamps wall-clock time.
 */
export function peerSeenSince(startedAt: number, now: number): Date {
  return new Date(Math.max(startedAt, now - DAEMON_PEER_FRESH_MS));
}

export function holdsPeerConnection(
  daemon: { presence: "offline" | "connected"; lastSeenAt: Date },
  seenSince: Date,
): boolean {
  return daemon.presence === "connected" && daemon.lastSeenAt.getTime() >= seenSince.getTime();
}
