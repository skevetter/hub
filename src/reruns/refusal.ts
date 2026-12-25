/** Why a past run cannot run again, in the words the dialog and the API use. Safe for the browser. */
export const rerunRefusals = [
  "run_active",
  "test_run",
  "run_rejected",
  "payload_expired",
  "trigger_missing",
  "trigger_disabled",
  "inputs_changed",
  "not_allowed",
] as const;
export type RerunRefusal = (typeof rerunRefusals)[number];

export const rerunRefusalMessages: Record<RerunRefusal, string> = {
  run_active: "This run has not finished. Stop it first.",
  test_run: "This was a test run. Test the trigger again instead.",
  run_rejected: "This run was rejected before it started, so there is nothing to run again.",
  payload_expired:
    "The event data for this run was deleted by the retention policy, so it cannot run again.",
  trigger_missing:
    "The trigger was deleted or renamed, or no longer listens for this event, so it cannot run again.",
  trigger_disabled: "The trigger is turned off. Turn it on to run this again.",
  inputs_changed: "The trigger's inputs changed since this run, so its event cannot be used again.",
  not_allowed: "You don't have permission to run this again.",
};
