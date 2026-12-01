import { useMutation } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useRef, useState, type SyntheticEvent } from "react";
import { FailureAlert } from "../components/app/failure-alert.js";
import { FormActions } from "../components/app/form-actions.js";
import { Section } from "../components/app/section.js";
import { toast } from "../components/app/toast-store.js";
import { Button } from "../components/ui/button.js";
import { formValue } from "./account-actions.js";
import { useActiveAccount } from "./active-account.js";
import { changePassword, selectOrganization } from "./functions.js";
import { PasswordFields } from "./password-fields.js";

const UNCONFIRMED_TITLE = "Password change not confirmed";
const UNCONFIRMED_MESSAGE =
  "Hub could not confirm whether your password changed. Sign in again with the new password. If it is rejected, try your previous one.";

const RELOAD_HINT = "Reload the page or sign in again to choose your organization.";

async function organizationRestored(
  select: () => ReturnType<ReturnType<typeof useServerFn<typeof selectOrganization>>>,
): Promise<boolean> {
  try {
    const result = await select();
    return result.status === "ok" && result.data.state === "complete";
  } catch {
    return false;
  }
}

function usePasswordSave() {
  const form = useRef<HTMLFormElement>(null);
  const command = useServerFn(changePassword);
  const selectCommand = useServerFn(selectOrganization);
  const { organization } = useActiveAccount();
  const save = useMutation({
    mutationFn: command,
    onSuccess: async (result) => {
      if (result.status !== "ok") return;
      form.current?.reset();
      // Changing the password replaces the session, and a new session has no active organization.
      const restored = await organizationRestored(() =>
        selectCommand({ data: { organizationId: organization.id } }),
      );
      toast({
        id: "profile-password-saved",
        title: "Password changed",
        ...(restored ? {} : { description: RELOAD_HINT }),
      });
    },
  });
  const [mismatch, setMismatch] = useState<string>();
  const submit = useCallback(
    (event: SyntheticEvent<HTMLFormElement>) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const newPassword = formValue(data, "newPassword");
      if (newPassword !== formValue(data, "confirmPassword")) {
        setMismatch("New passwords do not match.");
        save.reset();
        return;
      }
      setMismatch(undefined);
      save.mutate({ data: { currentPassword: formValue(data, "currentPassword"), newPassword } });
    },
    [save],
  );
  return { form, save, submit, mismatch };
}

export function PasswordSection() {
  const { form, save, submit, mismatch } = usePasswordSave();
  const failed = save.isError || save.data?.status === "error";
  return (
    <Section
      title="Password"
      description="Changing it signs you out on your other devices. This one stays signed in."
    >
      <form
        ref={form}
        aria-label="Change password"
        onSubmit={submit}
        className="grid max-w-md gap-4"
      >
        {failed ? (
          <FailureAlert
            title={save.isError ? UNCONFIRMED_TITLE : "Password not changed"}
            error={save.data}
            fallback={UNCONFIRMED_MESSAGE}
            focusOnArrival
          />
        ) : null}
        <PasswordFields confirmError={mismatch} />
        <FormActions>
          <Button type="submit" disabled={save.isPending}>
            Change password
          </Button>
        </FormActions>
      </form>
    </Section>
  );
}
