import { useCallback, useState, useSyncExternalStore } from "react";

/**
 * A yes or no this member chose on this browser, e.g. a card they minimized. Hub has no table for
 * per-member interface choices, so the browser holds it; a browser that refuses storage simply
 * forgets, which costs the member one click.
 */
export function readMemberFlag(key: string): boolean | undefined {
  try {
    const stored = globalThis.localStorage.getItem(key);
    if (stored === "1") return true;
    if (stored === "0") return false;
    return undefined;
  } catch {
    return undefined;
  }
}

export function rememberMemberFlag(key: string, value: boolean): void {
  try {
    globalThis.localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // The choice still holds for this visit.
  }
}

export function memberFlagKey(name: string, organizationId: string, accountId: string): string {
  return `hub:${name}:${organizationId}:${accountId}`;
}

const NEVER_NOTIFIES = () => () => undefined;

/**
 * The stored choice is read after mount: the server cannot see it, and a first client render
 * that disagreed with the server's would be a hydration mismatch.
 */
export function useMemberFlag(key: string, initial: boolean): [boolean, (value: boolean) => void] {
  const stored = useSyncExternalStore(
    NEVER_NOTIFIES,
    () => readMemberFlag(key),
    () => undefined,
  );
  const [value, setValue] = useState(initial);
  const [applied, setApplied] = useState<{ key: string; stored: boolean | undefined }>();
  // Re-applying only when the key changes or the first stored value shows up keeps a change made
  // in another tab from rewriting a checklist someone is reading.
  const firstRead = applied?.stored === undefined && stored !== undefined;
  if (applied?.key !== key || firstRead) {
    setApplied({ key, stored });
    if (stored !== undefined) setValue(stored);
  }
  const change = useCallback(
    (next: boolean) => {
      setValue(next);
      rememberMemberFlag(key, next);
    },
    [key],
  );
  return [value, change];
}
