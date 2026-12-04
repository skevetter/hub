const REASON_LABELS: Readonly<Record<string, string>> = {
  "heartbeat timeout": "no heartbeat",
  "handshake timeout": "did not finish connecting",
  revoked: "revoked",
  "daemon session permissions do not match enrollment": "permissions do not match",
  "invalid daemon message": "invalid message",
  "server shutdown": "Hub restarted",
  replaced: "replaced by a new connection",
};

const CODE_LABELS: Readonly<Record<number, string>> = {
  1000: "closed normally",
  1001: "daemon went away",
  1006: "connection lost",
};

/** Plain wording for the last close Hub recorded; the reason is already limited to Hub's own text. */
export function describeDaemonClose(code: number, reason: string | null): string {
  const label = (reason === null ? undefined : REASON_LABELS[reason]) ?? CODE_LABELS[code];
  return label === undefined ? `code ${code}` : `${label} (code ${code})`;
}
