interface RunNowOptions {
  enabled: boolean;
  manual: boolean;
  noCallers: boolean;
  blockers: readonly string[];
  canManage: boolean;
}

export function runNowBlockedReason({
  enabled,
  manual,
  noCallers,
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
  if (noCallers) {
    return canManage
      ? "Run now is unavailable because no one is allowed to run this trigger. Add allowed users in Edit."
      : "Run now is unavailable because no one is allowed to run this trigger. An organization admin can change that.";
  }
  if (blockers.length > 0) {
    return `Run now is unavailable because this trigger is blocked: ${blockers[0]}.`;
  }
  return null;
}
