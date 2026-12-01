import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useState, type SyntheticEvent } from "react";
import { FailureAlert } from "../components/app/failure-alert.js";
import { FormActions } from "../components/app/form-actions.js";
import { FormField } from "../components/app/form-field.js";
import { PageHeader } from "../components/app/page.js";
import { Section } from "../components/app/section.js";
import { toast } from "../components/app/toast-store.js";
import { Button } from "../components/ui/button.js";
import type { Result } from "../contract/respond.js";
import { useActiveAccount } from "./active-account.js";
import { formValue } from "./account-actions.js";
import { PROFILE_NAME_MAX_LENGTH, updateProfileName } from "./functions.js";

type EmptyResult = Result<Record<string, never>>;

const SAVE_FALLBACK =
  "Hub did not receive the result. Your name may not have changed; reload the page to check.";

function useProfileNameSave() {
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: useServerFn(updateProfileName) as (
      input: Parameters<typeof updateProfileName>[0],
    ) => Promise<EmptyResult>,
    onSuccess: async (result) => {
      if (result.status !== "ok") return;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["account"] }),
        queryClient.invalidateQueries({ queryKey: ["organization-team"] }),
      ]);
      toast({ id: "profile-name-saved", title: "Name saved" });
    },
  });
  const [validation, setValidation] = useState<string>();
  const submit = useCallback(
    (event: SyntheticEvent<HTMLFormElement>) => {
      event.preventDefault();
      const name = formValue(new FormData(event.currentTarget), "name").trim();
      if (name === "") {
        setValidation("Enter a name.");
        return;
      }
      setValidation(undefined);
      save.mutate({ data: { name } });
    },
    [save],
  );
  return { save, submit, validation };
}

export function ProfilePanel() {
  const { account } = useActiveAccount();
  const { save, submit, validation } = useProfileNameSave();
  const failed = save.isError || save.data?.status === "error";
  return (
    <>
      <PageHeader title="Profile" description="How you appear to the people on your teams." />
      <Section>
        <form
          key={account.name}
          aria-label="Your name"
          onSubmit={submit}
          className="grid max-w-md gap-4"
        >
          {failed ? (
            <FailureAlert
              title="Name not saved"
              error={save.data}
              fallback={SAVE_FALLBACK}
              focusOnArrival
            />
          ) : null}
          <FormField
            label="Name"
            name="name"
            id="profile-name"
            kind="text"
            autoComplete="name"
            defaultValue={account.name}
            maxLength={PROFILE_NAME_MAX_LENGTH}
            readOnly={save.isPending}
            {...(validation === undefined ? {} : { error: validation })}
            required
          />
          <FormField
            label="Email"
            name="email"
            id="profile-email"
            kind="email"
            value={account.email}
            readOnly
            description="Your sign-in address. It cannot be changed here."
          />
          <FormActions>
            <Button type="submit" disabled={save.isPending}>
              Save name
            </Button>
          </FormActions>
        </form>
      </Section>
    </>
  );
}
