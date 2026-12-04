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
