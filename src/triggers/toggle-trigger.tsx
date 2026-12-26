import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useState } from "react";

import { ConfirmAction } from "../components/app/confirm-action.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { toast } from "../components/app/toast-store.js";
import { bulkTriggers } from "./functions.js";
import type { TriggerReadScope } from "./read-runs.js";
import { canceledRunsSentence, useUnstartedRunCount } from "./unstarted-runs.js";

/** Turns the trigger on screen on or off, through the same command as the list's bulk actions. */
export function useToggleTrigger({ organizationSlug, triggerId }: TriggerReadScope) {
  const command = useServerFn(bulkTriggers);
  const queryClient = useQueryClient();
  const toggle = useMutation({
    mutationFn: async (action: "enable" | "disable") => {
      const answer = await command({ data: { organizationSlug, action, ids: [triggerId] } });
      return { action, answer };
    },
    onSuccess: async ({ action, answer }) => {
      if (answer.status !== "ok" || refusal(answer.data.results) !== null) return;
      toast({
        id: `trigger-toggled:${organizationSlug}`,
        scope: organizationSlug,
        title: action === "enable" ? "Trigger turned on" : "Trigger turned off",
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["triggers", organizationSlug] }),
        queryClient.invalidateQueries({ queryKey: ["trigger-limits", organizationSlug] }),
      ]);
    },
  });
  const answer = toggle.data?.answer;
  const refused = answer?.status === "ok" ? refusal(answer.data.results) : null;
  const failure = answer?.status === "error" ? answer : (refused ?? toggle.error);
  return { toggle, failure };
}

/** Why the trigger did not change, when the command ran and said it could not. */
function refusal(results: readonly { status: string; message: string | null }[]): string | null {
  const [result] = results;
  if (result?.status === "not_found") return "This trigger no longer exists.";
  if (result?.status !== "failed") return null;
  return result.message ?? "Hub couldn't change this trigger.";
}

type Toggle = ReturnType<typeof useToggleTrigger>;

export function ToggleTriggerButton({
  name,
  enabled,
  description,
  scope,
  runner: { toggle },
}: {
  name: string;
  enabled: boolean;
  /** What the trigger does and its limits, read back before it is turned on. */
  description: string;
  scope: TriggerReadScope;
  runner: Toggle;
}) {
  const { mutate } = toggle;
  const [open, setOpen] = useState(false);
  const counted = useUnstartedRunCount(scope.organizationSlug, [scope.triggerId], open && enabled);
  const count = enabled ? counted : 0;
  const confirm = useCallback(() => mutate(enabled ? "disable" : "enable"), [mutate, enabled]);
  const label = enabled ? "Turn off" : "Turn on";
  const effect = enabled
    ? [
        "Its events stop starting runs.",
        count === undefined ? "" : canceledRunsSentence(count),
        "Runs already in progress carry on.",
      ]
    : [description, "Events from now on start runs."];
  return (
    <ConfirmAction
      label={label}
      size="default"
      busy={toggle.isPending}
      title={`${label} ${name}?`}
      description={effect.filter(Boolean).join(" ")}
      open={open}
      onOpenChange={setOpen}
      confirmDisabled={count === undefined}
      confirmLabel={`${label} trigger`}
      cancelLabel="Cancel"
      onConfirm={confirm}
    />
  );
}

export function ToggleTriggerFailure({
  enabled,
  runner: { failure },
}: {
  enabled: boolean;
  runner: Toggle;
}) {
  if (!failure) return null;
  return (
    <FailureAlert
      page
      title={enabled ? "Trigger not turned off" : "Trigger not turned on"}
      error={failure}
      fallback="Hub couldn't change this trigger."
    />
  );
}
