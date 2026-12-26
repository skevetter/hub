import { revokeKeysOfDeletedTriggers } from "../auth/deleted-trigger-keys.js";
import { ScheduleRepository } from "../triggers/schedule/index.js";
import { OrganizationTriggerNotFoundError } from "./errors.js";
import type { QueryHandle, TransactionHandle } from "./runtime/index.js";
import type { Locks } from "./runtime/locks/index.js";
import type { DeletedOrganizationTriggerRecord } from "./types.js";

/**
 * Stops a trigger for good without removing what its runs point at. Every route and the schedule
 * go, so no event can start it, and its webhook keys are revoked. The row stays with no active revision, which hides it from every
 * trigger read, including one by an older release.
 */
export async function deleteTrigger(
  locks: Locks,
  client: TransactionHandle,
  organizationId: string,
  triggerId: string,
): Promise<{ runtimeProjectId: string | null }> {
  const deleted = await client.query<{ runtime_project_id: string | null }>(
    `update organization_triggers
        set deleted_at = clock_timestamp(), deleted_name = name, name = 'deleted:' || id,
            enabled = false, active_revision_id = null, updated_at = clock_timestamp()
      where id = $1 and organization_id = $2 and deleted_at is null
      returning runtime_project_id`,
    [triggerId, organizationId],
  );
  const [trigger] = deleted.rows;
  if (trigger === undefined) throw new OrganizationTriggerNotFoundError();
  await client.query("delete from organization_trigger_routes where trigger_id = $1", [triggerId]);
  await client.query("delete from project_trigger_routes where project_id = $1", [
    trigger.runtime_project_id,
  ]);
  await ScheduleRepository.synchronize(client, triggerId, undefined, new Date());
  await revokeKeysOfDeletedTriggers(locks, client, triggerId);
  return { runtimeProjectId: trigger.runtime_project_id };
}

export async function listDeletedTriggers(
  client: QueryHandle,
  organizationId: string,
): Promise<DeletedOrganizationTriggerRecord[]> {
  const { rows } = await client.query<{ id: string; name: string; runtime_project_id: string }>(
    `select id, deleted_name as name, runtime_project_id from organization_triggers
      where organization_id = $1 and deleted_at is not null and runtime_project_id is not null
      order by deleted_name collate "C", id`,
    [organizationId],
  );
  return rows.map((row) => ({
    id: row.id,
    organizationId,
    name: row.name,
    runtimeProjectId: row.runtime_project_id,
  }));
}
