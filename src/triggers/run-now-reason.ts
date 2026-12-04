interface RunNowOptions {
  enabled: boolean;
  manual: boolean;
  script: boolean;
  noCallers: boolean;
  /** A preserved multi-step workflow, which cannot be edited in the trigger editor. */
  legacy: boolean;
  blockers: readonly string[];
  canManage: boolean;
}

export function runNowBlockedReason({
  enabled,
  manual,
  script,
  noCallers,
  legacy,
  blockers,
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
    return "Run now is unavailable for a trigger that runs a script. Start it from the API with a key bound to an allowed actor.";
  }
  if (noCallers) {
    if (legacy && canManage) {
      return "Run now is unavailable because no one is allowed to run this trigger. Its legacy workflow is read-only here. Copy its YAML and use the migration guide to replace it.";
    }
    return canManage
      ? "Run now is unavailable because no one is allowed to run this trigger. Add allowed users in Edit."
      : "Run now is unavailable because no one is allowed to run this trigger. An organization admin can change that.";
  }
  if (blockers.length > 0) {
    return `Run now is unavailable because this trigger is blocked: ${blockers[0]}.`;
  }
  return null;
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
