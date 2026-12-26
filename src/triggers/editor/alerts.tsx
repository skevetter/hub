import { FailureAlert, NoticeAlert, WarningAlert } from "../../components/app/failure-alert.js";
import type { TriggerFieldErrors } from "../configuration/editor.js";

/**
 * Everything standing between this form and a saved trigger, said once at the top.
 *
 * The marks beside the fields are only useful to a reader who can already see them: the field
 * in the way may be three sections below the button that was pressed, it is always off screen on
 * a phone, and one of them — the daemon, when the organization has none — has no control on the
 * page to be marked at all. The summary takes the keyboard when it arrives, so pressing a button
 * that cannot do anything yet always answers in the same place.
 */
export function TriggerRefusalSummary({
  errors,
  documentError,
}: {
  errors: TriggerFieldErrors;
  documentError: string | undefined;
}) {
  const reasons = documentError === undefined ? Object.values(errors) : [documentError];
  const [first] = reasons;
  if (first === undefined) return null;
  return (
    <FailureAlert
      title="This trigger is not ready to save"
      error={reasons.length === 1 ? first : "Fix these fields and submit again."}
      fallback="This trigger is missing something the document needs."
      details={
        reasons.length === 1 ? undefined : (
          <ul className="grid gap-1">
            {reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        )
      }
      focusOnArrival
    />
  );
}

/**
 * Why the form view is not available for this document, said once. The `reason` is the schema's
 * own words about the YAML on screen, which is also the reason the Form segment above is
 * disabled — a control that cannot be pressed is explained on the page, not in a tooltip.
 */
export function TriggerCompatibilityAlert({
  legacy,
  advanced,
  reason,
}: {
  legacy: boolean;
  advanced: boolean;
  reason: string | undefined;
}) {
  if (!legacy && advanced) return <YamlOnlyNotice reason={reason} />;
  if (!legacy && reason === undefined) return null;
  return (
    <WarningAlert title={legacy ? "Legacy multi-step workflow" : "Form editing unavailable"}>
      {legacy ? (
        <p>
          This workflow remains runnable. Copy this YAML and use the migration guide to replace it
          with one self-contained trigger per event. Form editing is disabled.
        </p>
      ) : (
        <>
          <p>This YAML cannot be edited as a form until it parses against the trigger schema.</p>
          <p>{reason}</p>
        </>
      )}
    </WarningAlert>
  );
}

/** A valid document the form cannot show is nothing to warn about. */
function YamlOnlyNotice({ reason }: { reason: string | undefined }) {
  return (
    <NoticeAlert tone="neutral" title="Edited as YAML">
      <p>The form cannot show everything here. Hub keeps every field as written.</p>
      {reason === undefined ? null : <p>{reason}</p>}
    </NoticeAlert>
  );
}
