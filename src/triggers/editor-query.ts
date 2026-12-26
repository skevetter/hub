import type { Query, QueryClient } from "@tanstack/react-query";
import type { Result } from "../contract/respond.js";
import type { TriggerStepsView } from "./step-view.js";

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

function holdsManagerData({ queryKey, state }: Query): boolean {
  const [, , kind, , role] = queryKey;
  if (kind === "editor" || kind === "history") return true;
  if (kind === "steps") return role === MANAGER_STEPS;
  if (kind !== "read") return false;
  const data: unknown = state.data;
  return typeof data === "object" && data !== null && Reflect.get(data, "canManage") === true;
}

/**
 * Forgets what a viewer who can no longer manage triggers must not see again: the editor's
 * snapshot, the manager's steps and the manager's read snapshot of every trigger. A query that is
 * fetching right now is left to deliver its own answer.
 */
export function dropManagerQueries(
  queryClient: Pick<QueryClient, "removeQueries">,
  organizationSlug: string,
): void {
  queryClient.removeQueries({
    queryKey: ["triggers", organizationSlug],
    predicate: (query) => query.state.fetchStatus !== "fetching" && holdsManagerData(query),
  });
}

/** Clears the same data as `dropManagerQueries` and refetches what is on screen. */
export function resetManagerQueries(
  queryClient: Pick<QueryClient, "resetQueries">,
  organizationSlug: string,
): Promise<void> {
  return queryClient
    .resetQueries({ queryKey: ["triggers", organizationSlug], predicate: holdsManagerData })
    .then(() => undefined);
}

/** A manager's steps request that came back redacted shows the role changed since the page read. */
export function lostManagerAccess(canManage: boolean, view: TriggerStepsView | null): boolean {
  return canManage && view?.status === "ready" && view.redacted === true;
}

/** The server's message when it refused to authorize a save, null for any other outcome. */
export function refusalOf(result: Result<unknown>): string | null {
  return result.status === "error" && result.refused === true ? result.error.message : null;
}
