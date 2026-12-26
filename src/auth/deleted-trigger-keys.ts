import type { TransactionHandle } from "../db/runtime/index.js";
import type { Locks } from "../db/runtime/locks/index.js";
import { revokeWithClient } from "./api-keys.js";

/**
 * A deleted trigger's webhook keys. A signed key names its trigger by id. A bearer webhook key,
 * one limited to events:send and a single trigger, names it only, so it counts as long as no
 * trigger uses that name again: from then on it belongs to the new one.
 *
 * Cleaning up after the fact cannot see which trigger a bearer key was made for, so it also asks
 * that the deleted trigger already carried the name when the key was made. That keeps a key made
 * for a trigger since renamed, or for one not created yet.
 */
const keysOfDeletedTriggers = `
  select key.id, key.organization_id
  from organization_api_keys as key
  where key.revoked_at is null and exists (
    select 1 from organization_triggers as deleted
    where deleted.organization_id = key.organization_id and deleted.deleted_at is not null
      and ($1::uuid is null or deleted.id = $1)
      and (
        deleted.id = key.webhook_target_trigger_id
        or (
          key.webhook_auth_mode is null and key.scopes = array['events:send']::text[]
          and key.allowed_triggers = array[deleted.deleted_name]::text[]
          and key.created_at <= deleted.deleted_at
          and ($1::uuid is not null or (
            select revision.normalized_configuration->'triggers'->0->>'name'
            from organization_trigger_revisions as revision
            where revision.trigger_id = deleted.id and revision.created_at <= key.created_at
            order by revision.version desc
            limit 1
          ) = deleted.deleted_name)
          and not exists (
            select 1 from organization_triggers as live
            where live.organization_id = key.organization_id and live.deleted_at is null
              and live.name = deleted.deleted_name
          )
        )
      )
  )
  order by key.id`;

/** For one trigger as it is deleted, or with no id for every trigger deleted before. */
export async function revokeKeysOfDeletedTriggers(
  locks: Locks,
  client: TransactionHandle,
  triggerId?: string,
): Promise<void> {
  const { rows } = await client.query<{ id: string; organization_id: string }>(
    keysOfDeletedTriggers,
    [triggerId ?? null],
  );
  for (const { id, organization_id: organizationId } of rows) {
    await revokeWithClient(locks, client, { organizationId, id, triggerName: undefined });
  }
}
