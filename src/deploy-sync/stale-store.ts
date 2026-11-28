import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
let stale = false;

/** Once a tab knows it is behind the server it stays so until it reloads. */
export function markStale(): void {
  if (stale) return;
  stale = true;
  for (const listener of listeners) listener();
}

export function isStale(): boolean {
  return stale;
}

export function resetStale(): void {
  if (!stale) return;
  stale = false;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useStale(): boolean {
  return useSyncExternalStore(subscribe, isStale, () => false);
}
