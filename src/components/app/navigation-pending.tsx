import { useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { Spinner } from "./loading.js";
import { afterDelay, PENDING_CUE_DELAY_MS } from "./pending-delay.js";

function useDelayed(active: boolean, ms: number): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!active) return undefined;
    const cancel = afterDelay(ms, () => setElapsed(true));
    return () => {
      cancel();
      setElapsed(false);
    };
  }, [active, ms]);
  return active && elapsed;
}

/**
 * A page that reads its data before the route changes leaves the old page on screen while it
 * waits, so a slow read looks like a click that did nothing. This says the app is working, after
 * a short delay, without replacing what the reader is looking at. The sighted cue is fixed under
 * the headers so it moves nothing and covers neither the pager nor the sticky actions. A live
 * region that stays mounted carries the same words, since one that mounts already full is not
 * announced. It has no status role, because other code reads the status role as the one in view.
 * A route skeleton already says it, so the cue stands down while one is showing.
 */
export function NavigationPending() {
  const waiting = useRouterState({
    select: (state) =>
      state.isLoading && !state.matches.some((match) => match.status === "pending"),
  });
  const visible = useDelayed(waiting, PENDING_CUE_DELAY_MS);
  return (
    <>
      <p aria-live="polite" data-slot="navigation-pending" className="sr-only">
        {visible ? "Loading" : ""}
      </p>
      {visible ? (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed top-14 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-sm border border-input bg-background px-3 py-2 text-sm text-muted-foreground shadow-floating"
        >
          <Spinner />
          Loading
        </div>
      ) : null}
    </>
  );
}
