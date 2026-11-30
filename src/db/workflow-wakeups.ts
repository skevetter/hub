const DAEMON_UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;

/** Parameters: now, dispatchable daemon uuids, excluded run ids. */
export const CLAIM_WORKFLOW_WAKEUP_SQL = `select * from workflow_wakeups
  where (available_at <= $1 or waiting_for_daemon_id = any($2::uuid[]))
    and (lease_expires_at is null or lease_expires_at <= $1)
    and not (trigger_run_id = any($3::uuid[]))
  order by available_at, trigger_run_id
  for update skip locked limit 1`;

export function wakeupDaemonUuid(id: string): string | null {
  return DAEMON_UUID.test(id) ? id.toLowerCase() : null;
}
