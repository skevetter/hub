import { useCallback, type SyntheticEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { replaceApiKeyProvidedSecret } from "../auth/functions.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { FormDialog } from "../components/app/form-dialog.js";
import { FormField } from "../components/app/form-field.js";

const FAILURE =
  "Hub did not confirm the replacement. The old secret may still be in use; try again.";

/** A sender that makes its own secret is rotated by pasting the new one here. */
export function ReplaceSecretDialog({
  record,
  organizationSlug,
  onClose,
}: {
  record: { id: string; name: string };
  organizationSlug: string;
  onClose: () => void;
}) {
  const replaceSecret = useServerFn(replaceApiKeyProvidedSecret);
  const queryClient = useQueryClient();
  const replace = useMutation({
    retry: false,
    mutationFn: (secret: string) =>
      replaceSecret({ data: { organizationSlug, id: record.id, secret } }),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ["api-keys"] });
      if (result.status === "ok") onClose();
    },
  });
  const submit = useCallback(
    (event: SyntheticEvent<HTMLFormElement>) => {
      event.preventDefault();
      const secret = new FormData(event.currentTarget).get("secret");
      if (typeof secret === "string") replace.mutate(secret);
    },
    [replace],
  );
  const failed = replace.data?.status === "error" ? replace.data.error.message : undefined;
  const error = replace.isError ? FAILURE : failed;
  return (
    <FormDialog
      open
      onOpenChange={onClose}
      title="Replace secret"
      description={`The current secret of ${record.name} stops working at once.`}
      label="Replace secret"
      submitLabel="Replace secret"
      busy={replace.isPending}
      onSubmit={submit}
    >
      <FormField
        kind="secret"
        id="replacement-secret"
        name="secret"
        label="New signing secret from the sender"
        required
        minLength={8}
        maxLength={512}
      />
      {error === undefined ? null : (
        <FailureAlert title="Secret not replaced" error={error} fallback={error} />
      )}
    </FormDialog>
  );
}
