import type { Database } from "../db/types.js";
import { legacyRunScope } from "../triggers/legacy-scope.js";
import { totalUsage } from "./format.js";
import type { RunUsageRecord } from "./store.js";

export interface TriggerUsage extends Omit<RunUsageRecord, "projectId" | "triggerName"> {
  /** Null for old project runs that no trigger owns, which have nothing to link to. */
  triggerId: string | null;
  triggerName: string;
  /** The trigger is gone, so its name may be shared with other rows. */
  deleted: boolean;
}

type TriggerReads = Pick<
  Database,
  | "listOrganizationTriggers"
  | "listDeletedOrganizationTriggers"
  | "findOrganizationTriggerMigrationRevision"
>;

interface Owner {
  id: string;
  name: string;
  deleted: boolean;
}

/**
 * One row per trigger, most expensive first. Runs belong to triggers the way Activity has it, so
 * a row and the list it links to hold the same runs.
 */
export async function usageByTrigger(
  database: TriggerReads,
  organizationId: string,
  rows: readonly RunUsageRecord[],
): Promise<TriggerUsage[]> {
  const owners = await runOwners(database, organizationId, rows);
  const grouped = new Map<string, TriggerUsage>();
  for (const row of rows) {
    const { projectId, triggerName, ...usage } = row;
    const owner = owners(row);
    const key = owner?.id ?? `${projectId}:${triggerName}`;
    const sum = grouped.get(key);
    grouped.set(key, sum === undefined ? firstRow(owner, triggerName, usage) : addRow(sum, usage));
  }
  return [...grouped.values()].toSorted(
    (a, b) =>
      (b.costUsd ?? -1) - (a.costUsd ?? -1) ||
      b.runs - a.runs ||
      a.triggerName.localeCompare(b.triggerName),
  );
}

type Usage = Omit<RunUsageRecord, "projectId" | "triggerName">;

function firstRow(owner: Owner | undefined, triggerName: string, usage: Usage): TriggerUsage {
  return {
    ...usage,
    triggerId: owner?.id ?? null,
    triggerName: owner?.name ?? triggerName,
    // No trigger owns these runs, so whatever ran them is gone.
    deleted: owner?.deleted ?? true,
  };
}

function addRow(sum: TriggerUsage, usage: Usage): TriggerUsage {
  return {
    ...sum,
    ...totalUsage([sum, usage]),
    runs: sum.runs + usage.runs,
    didNotFinish: sum.didNotFinish + usage.didNotFinish,
    agentRuns: sum.agentRuns + usage.agentRuns,
    runsWithoutCost: sum.runsWithoutCost + usage.runsWithoutCost,
    lastRunAt: sum.lastRunAt > usage.lastRunAt ? sum.lastRunAt : usage.lastRunAt,
  };
}

async function runOwners(
  database: TriggerReads,
  organizationId: string,
  rows: readonly RunUsageRecord[],
): Promise<(row: RunUsageRecord) => Owner | undefined> {
  const [existing, deleted] = await Promise.all([
    database.listOrganizationTriggers(organizationId),
    database.listDeletedOrganizationTriggers(organizationId),
  ]);
  const triggers = [
    ...existing.map(({ id, name, runtimeProjectId }) => ({
      id,
      name,
      runtimeProjectId,
      deleted: false,
    })),
    ...deleted.map(({ id, name, runtimeProjectId }) => ({
      id,
      name,
      runtimeProjectId,
      deleted: true,
    })),
  ];
  const current = new Map(triggers.map((trigger) => [trigger.runtimeProjectId, trigger]));
  const legacy = new Map<string, Owner>();
  // Migrated triggers are only looked up when some runs are not in a trigger's own project.
  if (rows.some(({ projectId }) => !current.has(projectId))) {
    await Promise.all(
      triggers.map(async (trigger) => {
        const scope = await legacyRunScope(database, trigger.id);
        if (scope.legacyProjectId === undefined || scope.legacyTriggerName === undefined) return;
        legacy.set(`${scope.legacyProjectId}:${scope.legacyTriggerName}`, trigger);
      }),
    );
  }
  return ({ projectId, triggerName }) =>
    current.get(projectId) ?? legacy.get(`${projectId}:${triggerName}`);
}
