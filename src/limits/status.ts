import { parseCompiledHubConfig } from "../config/compiler.js";
import { authoredLimits, type AuthoredLimits, type CompiledLimits } from "../config/limits.js";
import type { Database, OrganizationTriggerRecord } from "../db/types.js";
import { LIMIT_WINDOW_MS } from "./gate.js";
import type { LimitUsage } from "./store.js";

export interface TriggerLimitStatus extends LimitUsage {
  limits: AuthoredLimits;
  pause: { failures: number; pausedAt: string } | null;
}

/** The limits the trigger's active configuration sets, when it sets any. */
async function activeLimits(
  database: Database,
  trigger: OrganizationTriggerRecord,
): Promise<{ revisionId: string; limits: CompiledLimits } | undefined> {
  const revision = await database.findActiveProjectConfiguration(trigger.runtimeProjectId);
  if (revision === undefined) return undefined;
  const limits = parseCompiledHubConfig(revision.normalizedConfiguration).triggers.find(
    (candidate) => candidate.limits !== undefined,
  )?.limits;
  return limits === undefined ? undefined : { revisionId: revision.id, limits };
}

export async function readTriggerLimits(
  database: Database,
  trigger: OrganizationTriggerRecord,
  now = new Date(),
): Promise<TriggerLimitStatus | null> {
  const active = await activeLimits(database, trigger);
  if (active === undefined) return null;
  const { limits, revisionId } = active;
  const projectId = trigger.runtimeProjectId;
  const [usage, pause] = await Promise.all([
    database.limits.usage(
      { projectId, runNames: limits.runNames },
      new Date(now.getTime() - LIMIT_WINDOW_MS),
      limits.runCostUsd,
    ),
    database.limits.openPause({ projectId, scope: limits.scope, revisionId }),
  ]);
  return {
    ...usage,
    limits: authoredLimits(limits),
    pause:
      pause === undefined
        ? null
        : { failures: pause.failures, pausedAt: pause.pausedAt.toISOString() },
  };
}

/** False when the trigger was not paused. */
export async function resumeTrigger(
  database: Database,
  trigger: OrganizationTriggerRecord,
  resumedBy: string,
): Promise<boolean> {
  const active = await activeLimits(database, trigger);
  if (active === undefined) return false;
  return database.limits.resume({
    projectId: trigger.runtimeProjectId,
    scope: active.limits.scope,
    revisionId: active.revisionId,
    resumedBy,
  });
}
