import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useMemo, useState } from "react";
import { parseDocument } from "yaml";

import { ConfirmDialog } from "../components/app/confirm-action.js";
import { unstartedRunCount } from "./functions.js";

/** What turning a trigger off or deleting it does to its waiting runs. Null: not known. */
export function canceledRunsSentence(count: number | null): string {
  if (count === 0) return "";
  if (count === null) return "Runs which haven't started will be canceled.";
  return count === 1
    ? "1 run which hasn't started will be canceled."
    : `${String(count)} runs which haven't started will be canceled.`;
}

function useCountQuery(organizationSlug: string, triggerIds: readonly string[]) {
  const load = useServerFn(unstartedRunCount);
  const queryFn = async () => {
    const result = await load({ data: { organizationSlug, triggerIds: [...triggerIds] } });
    return result.status === "ok" ? result.data.count : null;
  };
  return { queryKey: ["unstarted-runs", organizationSlug, ...triggerIds], queryFn, staleTime: 0 };
}

/** The count for a confirmation, read each time it opens. Undefined while it is being read. */
export function useUnstartedRunCount(
  organizationSlug: string,
  triggerIds: readonly string[],
  open: boolean,
) {
  const query = useCountQuery(organizationSlug, triggerIds);
  const { data, isFetching, isError } = useQuery({ ...query, enabled: open });
  if (isError) return null;
  return isFetching ? undefined : data;
}

/** Holds a save which turns a trigger off until its author has seen what that cancels. */
export function useTurnOffConfirmation(
  organizationSlug: string,
  trigger: { id: string; name: string; enabled: boolean } | null,
  onSave: (yaml: string) => void,
) {
  const queryClient = useQueryClient();
  const query = useCountQuery(organizationSlug, trigger === null ? [] : [trigger.id]);
  const [pending, setPending] = useState<{ count: number | null; yaml: string }>();
  const dismiss = useCallback((open: boolean) => {
    if (!open) setPending(undefined);
  }, []);
  const confirmSave = async (yaml: string) => {
    const count = await queryClient.query(query).catch(() => null);
    if (count === 0) return onSave(yaml);
    setPending({ count, yaml });
  };
  const save = (yaml: string) => {
    if (trigger?.enabled !== true || !turnsOff(yaml)) return onSave(yaml);
    void confirmSave(yaml);
  };
  const confirmation = useMemo(
    () =>
      pending === undefined
        ? undefined
        : {
            title: `Turn off ${trigger?.name ?? "this trigger"}?`,
            description: `${canceledRunsSentence(pending.count)} Runs already in progress carry on.`,
            confirmLabel: "Turn off and save",
            cancelLabel: "Keep editing",
            onConfirm: () => onSave(pending.yaml),
          },
    [pending, trigger?.name, onSave],
  );
  const dialog =
    confirmation === undefined ? null : (
      <ConfirmDialog open onOpenChange={dismiss} confirmation={confirmation} />
    );
  return { save, dialog };
}

function turnsOff(yaml: string): boolean {
  try {
    return parseDocument(yaml).get("enabled") === false;
  } catch {
    return false;
  }
}
