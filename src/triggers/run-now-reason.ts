/** The server's answer for the signed-in viewer: dispatch's own reason codes, never the allowlist. */
export type RunNowEligibilityView =
  | { eligible: true }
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

const ELIGIBILITY_REASONS = {
  trigger_not_found:
    "Run now is unavailable because Hub cannot find this trigger's manual event in its active configuration.",
  actor_forbidden: "Run now is unavailable because this trigger doesn't allow your account.",
  key_actor_required:
    "Run now is unavailable for a trigger that runs a script. Scripts run only for an API key bound to an allowed actor.",
  invalid_input:
    "Run now sends no input, and this trigger has a required input without a default. Give the input a default to allow Run now.",
  trigger_filters_rejected:
    "Run now sends no input, so this trigger would run with its default inputs, and those do not match its input filters.",
  unverified_email: "Run now is unavailable until you verify your email.",
} as const;

const ELIGIBILITY_UNKNOWN =
  "Run now is unavailable because Hub could not check whether you can run this trigger. Reload the page to try again.";

interface RunNowOptions {
  enabled: boolean;
  manual: boolean;
  script: boolean;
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
  script,
  noCallers,
  legacy,
  eligibility,
  canManage,
}: RunNowOptions): string | null {
  if (!enabled) {
    return canManage
      ? "Run now is unavailable because this trigger is off. Turn it on from Edit."
      : "Run now is unavailable because this trigger is off. An organization admin can turn it on.";
  }
  if (!manual) {
    return "Run now is only for triggers with a manual event. This one starts when its configured event arrives.";
  }
  if (script) {
    return "Run now is unavailable for a trigger that runs a script. Scripts run only for an API key bound to an allowed actor.";
  }
  if (noCallers) return noCallersReason(legacy, canManage);
  if (eligibility === null) return ELIGIBILITY_UNKNOWN;
  return eligibility.eligible ? null : ELIGIBILITY_REASONS[eligibility.reason];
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
