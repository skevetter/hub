import { useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { LoadingLine } from "./loading.js";
import { afterDelay, PENDING_CUE_DELAY_MS } from "./pending-delay.js";

function useDelayed(active: boolean, ms: number): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!active) {
      setElapsed(false);
      return undefined;
    }
    return afterDelay(ms, () => setElapsed(true));
  }, [active, ms]);
  return active && elapsed;
}

/**
 * A page that reads its data before the route changes leaves the old page on screen while it
 * waits, so a slow read looks like a click that did nothing. This says the app is working, after
 * a short delay, without replacing what the reader is looking at. It is fixed so it moves nothing.
 */
export function NavigationPending() {
  const loading = useRouterState({ select: (state) => state.isLoading });
  const visible = useDelayed(loading, PENDING_CUE_DELAY_MS);
  if (!visible) return null;
  return (
    <div className="pointer-events-none fixed right-4 bottom-[calc(var(--shell-bottom-bar)+1rem)] z-20 rounded-sm border border-input bg-background px-3 py-2 shadow-floating md:bottom-4">
      <LoadingLine>Loading</LoadingLine>
    </div>
  );
}
