import type { QueryHandle, QueryRow } from "../db/runtime/index.js";

export interface RunAwaitingApproval {
  runId: string;
  triggerName: string;
}

interface AwaitingRow extends QueryRow {
  run_id: string;
  trigger_name: string;
}

/** Runs of the organization with an approval nobody has answered, the longest waiting first. */
export async function listRunsAwaitingApproval(
  database: QueryHandle,
  organizationId: string,
): Promise<RunAwaitingApproval[]> {
  const { rows } = await database.query<AwaitingRow>(
    `select run.id as run_id, run.configured_trigger_name as trigger_name
       from trigger_runs run
       join workflow_step_runs step on step.trigger_run_id = run.id
      where run.organization_id = $1 and run.status = 'running'
        and step.status = 'running' and step.agent_execution_id is null
        and step.output ->> 'wait' = 'approval'
      order by step.started_at, run.id`,
    [organizationId],
  );
  return rows.map((row) => ({
    runId: row.run_id,
    triggerName: row.trigger_name,
  }));
}
