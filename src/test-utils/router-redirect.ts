import type { AnyRedirect, AnyRouter } from "@tanstack/react-router";

/** The redirect a loader raised on the last server load, which a browser router would follow. */
export function loaderRedirect(router: AnyRouter): AnyRedirect | undefined {
  const result = router._serverResult;
  return result?.type === "redirect" ? result.redirect : undefined;
}
