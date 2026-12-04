import type { QueryClient } from "@tanstack/react-query";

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

/** A failed save may mean the editor is no longer allowed, so ask the server again. */
export function reauthorizeEditor(
  queryClient: Pick<QueryClient, "refetchQueries">,
  scope: { organizationSlug: string; triggerId: string | undefined },
): void {
  void queryClient.refetchQueries({
    queryKey: editorQueryKey(scope.organizationSlug, scope.triggerId ?? "new"),
    exact: true,
  });
}
