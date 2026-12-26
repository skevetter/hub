import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useState } from "react";

import { ConfirmAction } from "../components/app/confirm-action.js";
import { toast } from "../components/app/toast-store.js";
import { deleteTrigger } from "./functions.js";
import type { TriggerReadScope } from "./read-runs.js";
import { canceledRunsSentence, useUnstartedRunCount } from "./unstarted-runs.js";

/** Deletes the trigger on screen, then leaves for the list, since its page no longer exists. */
export function useDeleteTrigger({ organizationSlug, triggerId }: TriggerReadScope) {
  const command = useServerFn(deleteTrigger);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const deletion = useMutation({
    mutationFn: () => command({ data: { organizationSlug, triggerId } }),
    onSuccess: async (result) => {
      if (result.status !== "ok") return;
      await navigate({ to: "/o/$organizationSlug/triggers", params: { organizationSlug } });
      toast({
        id: `trigger-deleted:${organizationSlug}`,
        scope: organizationSlug,
        title: "Trigger deleted",
      });
      await queryClient.invalidateQueries({ queryKey: ["triggers", organizationSlug] });
    },
  });
  const failure = deletion.data?.status === "error" ? deletion.data : deletion.error;
  return { deletion, failure };
}

export function DeleteTriggerButton({
  name,
  scope,
  runner: { deletion },
}: {
  name: string;
  scope: TriggerReadScope;
  runner: ReturnType<typeof useDeleteTrigger>;
}) {
  const { mutate } = deletion;
  const confirm = useCallback(() => mutate(), [mutate]);
  const [open, setOpen] = useState(false);
  const count = useUnstartedRunCount(scope.organizationSlug, [scope.triggerId], open);
  const canceled = count === undefined ? "" : canceledRunsSentence(count);
  return (
    <ConfirmAction
      label="Delete"
      quiet
      destructive
      busy={deletion.isPending}
      title={`Delete ${name}?`}
      description={`It stops running, its webhook keys are revoked and it leaves the trigger list. ${canceled} Its past runs stay in Activity. You can't undo this.`.replace(
        "  ",
        " ",
      )}
      open={open}
      onOpenChange={setOpen}
      confirmDisabled={count === undefined}
      confirmLabel="Delete trigger"
      cancelLabel="Keep trigger"
      onConfirm={confirm}
    />
  );
}
