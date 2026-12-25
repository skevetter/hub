import type { QueryHandle } from "./runtime/index.js";

/** A run none of whose steps has begun: it is waiting its turn, or for its daemon. */
const UNSTARTED = `run.status = 'running' and not exists (
  select 1 from workflow_step_runs step
  where step.trigger_run_id = run.id and step.status <> 'pending')`;

export async function countUnstartedRuns(
  client: QueryHandle,
  organizationId: string,
  triggerId: string,
): Promise<number> {
  const { rows } = await client.query<{ total: number }>(
    `select count(*)::int as total from organization_triggers trigger
     join trigger_runs run on run.project_id = trigger.runtime_project_id
     where trigger.id = $1 and trigger.organization_id = $2 and ${UNSTARTED}`,
    [triggerId, organizationId],
  );
  return rows[0]?.total ?? 0;
}

/**
 * The project's runs which have not started, locked until the transaction ends. The runs are locked
 * first and their steps read afterwards, so a step which started meanwhile is seen.
 */
export async function lockUnstartedRunIds(
  client: QueryHandle,
  projectId: string,
): Promise<string[]> {
  await client.query(
    `select id from trigger_runs where project_id = $1 and status = 'running'
     order by created_at, id for update`,
    [projectId],
  );
  const { rows } = await client.query<{ id: string }>(
    `select run.id from trigger_runs run
     where run.project_id = $1 and ${UNSTARTED} order by run.created_at, run.id`,
    [projectId],
  );
  return rows.map(({ id }) => id);
}

/** The runtime project of a trigger which is on now, held until the transaction ends. */
export async function lockEnabledTriggerProject(
  client: QueryHandle,
  organizationId: string,
  triggerId: string,
): Promise<string | undefined> {
  const { rows } = await client.query<{ runtime_project_id: string | null }>(
    `select runtime_project_id from organization_triggers
     where id = $1 and organization_id = $2 and enabled and deleted_at is null for update`,
    [triggerId, organizationId],
  );
  return rows[0]?.runtime_project_id ?? undefined;
}
