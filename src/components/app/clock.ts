import { useCallback, useSyncExternalStore } from "react";

const MAX_TIMER_DELAY = 2 ** 31 - 1;

export function subscribeUntil(deadline: number, notify: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    const remaining = deadline - Date.now();
    if (!(remaining > 0)) return;
    timer = setTimeout(
      () => {
        notify();
        arm();
      },
      Math.min(remaining, MAX_TIMER_DELAY),
    );
  };
  arm();
  return () => clearTimeout(timer);
}

/** True until the deadline passes, then re-renders once. A NaN deadline is already past. */
export function useBefore(deadline: number): boolean {
  const subscribe = useCallback(
    (notify: () => void) => subscribeUntil(deadline, notify),
    [deadline],
  );
  const before = useCallback(() => Date.now() < deadline, [deadline]);
  return useSyncExternalStore(subscribe, before, before);
}
