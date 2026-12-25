import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "../components/app/toast-store.js";
import { refusalOf, resetManagerQueries } from "./editor-query.js";
import { saveTrigger } from "./functions.js";
import { savedToast } from "./saved-toast.js";

interface SaveOutcome {
  onSaved: () => Promise<void>;
  /** Withholds the editor's content, for a save the server refused to authorize. */
  refuse: (message: string) => void;
}

/** A refused save locks the editor and clears the manager's cached data; other failures do not. */
export function useSaveTrigger(organizationSlug: string, { onSaved, refuse }: SaveOutcome) {
  const queryClient = useQueryClient();
  const saveCommand = useServerFn(saveTrigger);
  return useMutation({
    mutationFn: saveCommand,
    onSuccess: async (result, variables) => {
      const refusal = refusalOf(result);
      if (refusal !== null) {
        refuse(refusal);
        await resetManagerQueries(queryClient, organizationSlug);
      }
      if (result.status !== "ok") return;
      await queryClient.invalidateQueries({ queryKey: ["triggers", organizationSlug] });
      await onSaved();
      toast(savedToast(organizationSlug, variables.data.triggerId, result.data.warnings));
    },
  });
}
