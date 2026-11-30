import * as React from "react";

const MOBILE_BREAKPOINT = 860;

function subscribe(notify: () => void) {
  const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`);
  mql.addEventListener("change", notify);
  return () => mql.removeEventListener("change", notify);
}

function isNarrow() {
  return window.innerWidth < MOBILE_BREAKPOINT;
}

export function useIsMobile() {
  return React.useSyncExternalStore(subscribe, isNarrow, () => false);
}
