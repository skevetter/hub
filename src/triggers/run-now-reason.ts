import type { RunNowForm } from "./run-now-form.js";

/** The server's answer for the signed-in viewer: dispatch's own reason codes, never the allowlist. */
type RunNowEligibilityView =
  | { eligible: true; form?: RunNowForm }
  | {
      eligible: false;
      reason:
        | "trigger_not_found"
        | "actor_forbidden"
        | "key_actor_required"
        | "invalid_input"
        | "trigger_filters_rejected"
        | "unverified_email";
    };

/** Said to someone who can edit the trigger, so the page puts the way to Edit after it. */
export const ADD_EMAIL_HINT = "Add your email to the allowed users to run it here.";

const ELIGIBILITY_REASONS = {
  trigger_not_found:
    "Run now is unavailable because Hub cannot find this trigger's manual event in its active configuration.",
  actor_forbidden: "Run now is unavailable because this trigger doesn't allow your account.",
  key_actor_required:
    "Run now is unavailable for a trigger that runs a script. Only an owner or admin it names by email can run it here.",
  invalid_input: "Run now sends no input, and this trigger has a required input with no default.",
  trigger_filters_rejected: "This trigger's input filters reject a run that sends no input.",
  unverified_email: "Run now is unavailable because your email isn't verified.",
} as const;

const ELIGIBILITY_UNKNOWN =
  "Run now is unavailable because Hub could not check whether you can run this trigger. Reload the page to try again.";

interface RunNowOptions {
  enabled: boolean;
  manual: boolean;
  noCallers: boolean;
  /** A preserved multi-step workflow, which cannot be edited in the trigger editor. */
  legacy: boolean;
  /** The server's answer for this viewer, or null when it could not tell. */
  eligibility: RunNowEligibilityView | null;
  canManage: boolean;
}

export function runNowBlockedReason({
  enabled,
  manual,
  noCallers,
  legacy,
  eligibility,
  canManage,
}: RunNowOptions): string | null {
  if (!enabled) {
    return canManage
      ? "Run now is unavailable because this trigger is off. Turn it on first."
      : "Run now is unavailable because this trigger is off. An organization admin can turn it on.";
  }
  if (!manual) {
    return "Run now is only for triggers with a manual event. This one starts when its configured event arrives.";
  }
  if (noCallers) return noCallersReason(legacy, canManage);
  if (eligibility === null) return ELIGIBILITY_UNKNOWN;
  if (eligibility.eligible) return null;
  if (eligibility.reason === "key_actor_required" && canManage) return ADD_EMAIL_HINT;
  return ELIGIBILITY_REASONS[eligibility.reason];
}

function noCallersReason(legacy: boolean, canManage: boolean): string {
  if (legacy && canManage) {
    return "Run now is unavailable because no one is allowed to run this trigger. Its legacy workflow is read-only here. Copy its YAML and use the migration guide to replace it.";
  }
  return canManage
    ? "Run now is unavailable because no one is allowed to run this trigger. Add allowed users in Edit."
    : "Run now is unavailable because no one is allowed to run this trigger. An organization admin can change that.";
}
/** What a manual caller can use: the Run now button, only a webhook request, or neither. */
export type ManualAccess = "run-now" | "webhook" | "none";

export function manualAccess(options: {
  enabled: boolean;
  noCallers: boolean;
  reason: string | null;
}): ManualAccess {
  if (options.reason === null) return "run-now";
  return options.enabled && !options.noCallers ? "webhook" : "none";
}

/** Why Run again is off for a run of a script trigger, in the words Run now uses. */
export function scriptRerunBlockedReason({
  unverified,
  canManage,
}: {
  unverified: boolean;
  canManage: boolean;
}): string {
  if (unverified) return "Run again is unavailable because your email isn't verified.";
  if (canManage) return ADD_EMAIL_HINT;
  return "Run again is unavailable for a trigger that runs a script. Only an owner or admin it names by email can run it here.";
}
