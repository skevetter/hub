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

/** Whether the text begins with the word itself, and not with a longer word starting with it. */
export function startsWithWord(text: string, word: string): boolean {
  const next = text.at(word.length);
  return text.startsWith(word) && (next === undefined || /\s/u.test(next));
}

/**
 * A message as the invocation parser reads it: without the marker it opens with. A marker holding
 * "=" is itself an input, so it stays.
 */
export function withoutMarker(body: string, marker: string | undefined): string {
  return marker === undefined ||
    marker.length === 0 ||
    marker.includes("=") ||
    !startsWithWord(body, marker)
    ? body
    : body.slice(marker.length).trimStart();
}
