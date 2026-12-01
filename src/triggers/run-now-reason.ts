import { parseDocument } from "yaml";
import { isScriptStep, TriggerDocumentSchema } from "./configuration/schema.js";
import { normalizeSteps } from "./configuration/steps.js";

interface RunNowOptions {
  enabled: boolean;
  manual: boolean;
  script: boolean;
  noCallers: boolean;
  blockers: readonly string[];
  canManage: boolean;
}

export function runNowBlockedReason({
  enabled,
  manual,
  script,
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
  if (script) {
    return "Run now is unavailable for a trigger that runs a script. Start it from the API with a key.";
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

export function triggerHasScriptStep(yaml: string): boolean {
  try {
    const parsed = TriggerDocumentSchema.safeParse(parseDocument(yaml).toJS());
    return parsed.success && normalizeSteps(parsed.data).steps.some(isScriptStep);
  } catch {
    return false;
  }
}
