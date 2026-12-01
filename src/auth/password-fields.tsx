import { FormField } from "../components/app/form-field.js";
import { PASSWORD_MIN_LENGTH } from "./instance-policy.js";

/** The three password inputs shared by the forced change and the Profile page. */
export function PasswordFields({ confirmError }: { confirmError?: string | undefined }) {
  return (
    <>
      <FormField
        label="Current password"
        name="currentPassword"
        id="current-password"
        kind="password"
        autoComplete="current-password"
        required
      />
      <FormField
        label="New password"
        name="newPassword"
        id="new-password"
        kind="password"
        autoComplete="new-password"
        minLength={PASSWORD_MIN_LENGTH}
        required
      />
      <FormField
        label="Confirm new password"
        name="confirmPassword"
        id="confirm-password"
        kind="password"
        autoComplete="new-password"
        minLength={PASSWORD_MIN_LENGTH}
        {...(confirmError === undefined ? {} : { error: confirmError })}
        required
      />
    </>
  );
}
