import type { QueryClient } from "@tanstack/react-query";
import type { Result } from "../contract/respond.js";

export function editorQueryKey(organizationSlug: string, triggerId: string) {
  return ["triggers", organizationSlug, "editor", triggerId] as const;
}

const MANAGER_STEPS = "manager";

/** A member's steps hide what a manager's show, so the two never share an answer. */
export function stepsQueryKey(organizationSlug: string, triggerId: string, canManage: boolean) {
  return [
    "triggers",
    organizationSlug,
    "steps",
    triggerId,
    canManage ? MANAGER_STEPS : "member",
  ] as const;
}

/** Forgets what a viewer who can no longer manage triggers must not see again. */
export function dropManagerQueries(
  queryClient: Pick<QueryClient, "removeQueries">,
  organizationSlug: string,
): void {
  queryClient.removeQueries({ queryKey: ["triggers", organizationSlug, "editor"] });
  queryClient.removeQueries({
    queryKey: ["triggers", organizationSlug, "steps"],
    predicate: ({ queryKey }) => queryKey[4] === MANAGER_STEPS,
  });
}

/** Clears the same data as `dropManagerQueries` and refetches what is on screen, once the server refused the viewer. */
export function resetManagerQueries(
  queryClient: Pick<QueryClient, "resetQueries">,
  organizationSlug: string,
): Promise<void> {
  return Promise.all([
    queryClient.resetQueries({ queryKey: ["triggers", organizationSlug, "editor"] }),
    queryClient.resetQueries({
      queryKey: ["triggers", organizationSlug, "steps"],
      predicate: ({ queryKey }) => queryKey[4] === MANAGER_STEPS,
    }),
  ]).then(() => undefined);
}

/** The server's message when it refused to authorize a save, null for any other outcome. */
export function refusalOf(result: Result<unknown>): string | null {
  return result.status === "error" && result.refused === true ? result.error.message : null;
}
