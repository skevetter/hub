import type { QueryHandle } from "../db/runtime/index.js";
import { wakeupDaemonUuid } from "../db/workflow-wakeups.js";
import { offlineReason, readOfflineMark } from "./offline-mark.js";

/** Beside any wait for room, so the step keeps its place in that queue. */
export async function writeOfflineMark(
  client: QueryHandle,
  stepRunId: string,
  daemons: readonly string[],
): Promise<void> {
  await client.query(
    `update workflow_step_runs set output = coalesce(output, '{}'::jsonb) || $2::jsonb
     where id = $1 and status = 'pending'
       and output -> 'daemon_offline' -> 'daemons' is distinct from $2::jsonb -> 'daemon_offline' -> 'daemons'`,
    [stepRunId, { daemon_offline: { daemons } }],
  );
}

/** Why a run which reached its deadline never started, when no daemon of its step was there. */
export async function readOfflineReason(
  client: QueryHandle,
  runId: string,
): Promise<string | undefined> {
  const { rows } = await client.query<{ output: unknown }>(
    `select output from workflow_step_runs
     where trigger_run_id = $1 and status = 'pending' and output -> 'daemon_offline' is not null
     limit 1`,
    [runId],
  );
  const ids = readOfflineMark(rows[0]?.output)?.daemons.flatMap((id) => wakeupDaemonUuid(id) ?? []);
  if (ids === undefined) return undefined;
  const found = await client.query<{ id: string; slug: string; presence: string }>(
    "select id, slug, presence from daemons where id = any($1::uuid[])",
    [ids],
  );
  if (found.rows.some(({ presence }) => presence === "connected")) return undefined;
  const first = found.rows.find(({ id }) => id === ids[0]);
  return first === undefined ? undefined : offlineReason(first.slug);
}
