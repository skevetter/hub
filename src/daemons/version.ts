const MAX_DAEMON_VERSION_LENGTH = 64;
const DAEMON_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/u;

/** A daemon reports its own version; store only a short, plain token and drop anything else. */
export function daemonVersionFrom(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const version = value.trim();
  if (version.length === 0 || version.length > MAX_DAEMON_VERSION_LENGTH) return null;
  return DAEMON_VERSION.test(version) ? version : null;
}
