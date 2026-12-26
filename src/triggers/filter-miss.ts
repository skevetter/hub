/** Why an event fails one filter, in words naming both values; undefined when it passes. */
export type FilterCheck = () => string | undefined;

/**
 * Matching and explaining read the same list, so an event matches exactly when there is no reason.
 */
export function firstMiss(checks: readonly FilterCheck[]): string | undefined {
  for (const check of checks) {
    const miss = check();
    if (miss !== undefined) return miss;
  }
  return undefined;
}

export function either(values: readonly string[]): string {
  return values.join(" or ");
}

/** The sender against the allowed users, any of whose names for the sender will do. */
export function senderMiss(
  allowed: readonly string[] | undefined,
  names: readonly (string | undefined)[],
  shown: string,
): string | undefined {
  if (allowed === undefined || allowed.length === 0) return "This trigger allows no user";
  if (allowed.includes("*") || names.some((name) => name !== undefined && allowed.includes(name)))
    return undefined;
  return `Sender ${shown} is not an allowed user`;
}

export function connectionMiss(
  wanted: string | undefined,
  actual: string | null | undefined,
): string | undefined {
  return wanted === undefined || wanted === actual
    ? undefined
    : "The event came through another connection than this trigger's";
}
