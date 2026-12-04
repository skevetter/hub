import type { CompiledTrigger } from "../config/compiler.js";
import { parseProjectConfiguration } from "../configuration/store.js";
import type { Database, OrganizationTriggerRecord } from "../db/types.js";
import {
  manualRunEligibility,
  type ManualRunEligibility,
  type ManualRunIdentity,
} from "./manual/provider.js";

/** What Run now can answer for a viewer: dispatch's own reasons, plus a mail check the page does first. */
export type RunNowEligibility =
  | ManualRunEligibility
  | { eligible: false; reason: "unverified_email" };

export interface RunNowTarget {
  triggers: readonly CompiledTrigger[];
  /**
   * The name manual dispatch matches: the one manual trigger the active configuration compiled.
   * A workflow renamed when projects were merged keeps its original compiled name, so the page
   * name cannot stand in for it. Undefined when the configuration has none or has several.
   */
  name: string | undefined;
}

export async function readRunNowTarget(
  database: Database,
  trigger: OrganizationTriggerRecord,
): Promise<RunNowTarget | undefined> {
  const revision = await database.findActiveProjectConfiguration(trigger.runtimeProjectId);
  if (revision === undefined) return undefined;
  let triggers: readonly CompiledTrigger[];
  try {
    triggers = parseProjectConfiguration(revision).triggers;
  } catch {
    return undefined;
  }
  const manual = triggers.filter(({ on }) => on === "manual.run");
  return { triggers, name: manual.length === 1 ? manual[0]?.name : undefined };
}

/** Null when this Hub cannot tell, so the page keeps what it knows from the document. */
export function runNowEligibility(
  target: RunNowTarget | undefined,
  identity: ManualRunIdentity,
): ManualRunEligibility | null {
  if (target === undefined) return null;
  if (target.name === undefined) return { eligible: false, reason: "trigger_not_found" };
  return manualRunEligibility(target.triggers, { trigger: target.name, identity });
}
