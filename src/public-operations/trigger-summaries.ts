import { declaredTriggerEvent } from "../triggers/event-key.js";
import { canRead, type RunReads } from "./runs.js";
import type { PublicAuthorization, PublicTrigger, PublicTriggerSummary } from "./types.js";

/**
 * Each trigger without its YAML. The last run is included only for a credential that may read it,
 * since listing triggers alone needs no `runs:read`.
 */
export function summarizeTriggers(
  triggers: readonly PublicTrigger[],
  access: PublicAuthorization,
  runReads: RunReads | undefined,
): Promise<PublicTriggerSummary[]> {
  return Promise.all(
    triggers.map(async ({ yaml, ...trigger }) => ({
      ...trigger,
      event: declaredTriggerEvent(yaml) ?? null,
      ...(await lastRun(trigger.name, access, runReads)),
    })),
  );
}

async function lastRun(
  name: string,
  access: PublicAuthorization,
  runReads: RunReads | undefined,
): Promise<Pick<PublicTriggerSummary, "lastRun" | "lastRunNote">> {
  const unread = (lastRunNote: string) => ({ lastRun: null, lastRunNote });
  if (!access.scopes.includes("runs:read")) return unread("this credential lacks runs:read");
  if (!canRead(access, name)) return unread("this key cannot read this trigger's runs");
  const listed = await runReads?.list(access, { limit: 1, trigger: name });
  if (listed?.status !== "listed") return unread("runs could not be read");
  const [run] = listed.runs;
  if (run === undefined) return unread("no run is kept for this trigger");
  return {
    lastRun: { id: run.id, status: run.status, createdAt: run.createdAt },
    lastRunNote: null,
  };
}
