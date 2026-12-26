import type { ExecutionUsage } from "../daemons/usage-meter.js";
import type { DatabaseRuntime, QueryRow } from "../db/runtime/index.js";
import { DID_NOT_FINISH_STATUSES, notSkipped } from "../triggers/run-status.js";

/** The runs of one configured name in one project, and what their agents reported. */
export interface RunUsageRecord {
  projectId: string;
  triggerName: string;
  /** Runs, with or without an agent step. Skipped runs are left out. */
  runs: number;
  /** How many of those runs failed or timed out. */
  didNotFinish: number;
  /** How many of those runs started an agent. The others, script runs among them, have no cost. */
  agentRuns: number;
  /** How many of the agent runs have an agent with no reported cost. */
  runsWithoutCost: number;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  /** When the newest of the runs was created, as an ISO timestamp. */
  lastRunAt: string;
}

export interface AgentUsageStore {
  /** Replaces what is kept for the execution. */
  record(executionId: string, usage: ExecutionUsage): Promise<void>;
  /** The organization's runs created since `since`, one row per project and trigger name. */
  runsSince(organizationId: string, since: Date): Promise<RunUsageRecord[]>;
}

/** A run counts once, and is missing a cost when any of its agents reported none. */
const RUN_USAGE = `with per_run as (
    select run.id, run.project_id, run.configured_trigger_name as trigger_name, run.status,
      run.created_at, bool_or(execution.id is not null) as has_agent,
      bool_or(execution.id is not null and (execution.usage->>'costUsd') is null) as without_cost,
      sum((execution.usage->>'inputTokens')::numeric) as input_tokens,
      sum((execution.usage->>'cachedInputTokens')::numeric) as cached_input_tokens,
      sum((execution.usage->>'outputTokens')::numeric) as output_tokens,
      sum((execution.usage->>'costUsd')::numeric) as cost_usd
    from trigger_runs run
    left join workflow_step_runs step on step.trigger_run_id = run.id
    left join agent_executions execution on execution.id = step.agent_execution_id
    where run.organization_id = $1 and run.created_at >= $2 and ${notSkipped("run.rejection")}
    group by run.id
  )
  select project_id, trigger_name, count(*) as runs,
    count(*) filter (where status = any($3::text[])) as did_not_finish,
    count(*) filter (where has_agent) as agent_runs,
    count(*) filter (where without_cost) as runs_without_cost,
    max(created_at) as last_run_at,
    sum(input_tokens) as input_tokens, sum(cached_input_tokens) as cached_input_tokens,
    sum(output_tokens) as output_tokens, sum(cost_usd) as cost_usd
  from per_run
  group by project_id, trigger_name`;

interface RunUsageRow extends QueryRow {
  project_id: string;
  trigger_name: string;
  runs: string;
  did_not_finish: string;
  agent_runs: string;
  runs_without_cost: string;
  last_run_at: Date | string;
  input_tokens: string | null;
  cached_input_tokens: string | null;
  output_tokens: string | null;
  cost_usd: string | null;
}

function toRunUsageRecord(row: RunUsageRow): RunUsageRecord {
  const number = (value: string | null) => (value === null ? null : Number(value));
  return {
    projectId: row.project_id,
    triggerName: row.trigger_name,
    runs: Number(row.runs),
    didNotFinish: Number(row.did_not_finish),
    agentRuns: Number(row.agent_runs),
    runsWithoutCost: Number(row.runs_without_cost),
    inputTokens: number(row.input_tokens),
    cachedInputTokens: number(row.cached_input_tokens),
    outputTokens: number(row.output_tokens),
    costUsd: number(row.cost_usd),
    lastRunAt: new Date(row.last_run_at).toISOString(),
  };
}

export class AgentUsageRepository implements AgentUsageStore {
  constructor(private readonly runtime: DatabaseRuntime) {}

  async record(executionId: string, usage: ExecutionUsage): Promise<void> {
    await this.runtime.query("update agent_executions set usage = $2 where id = $1", [
      executionId,
      JSON.stringify(usage),
    ]);
  }

  async runsSince(organizationId: string, since: Date): Promise<RunUsageRecord[]> {
    const rows = await this.runtime.query<RunUsageRow>(RUN_USAGE, [
      organizationId,
      since,
      [...DID_NOT_FINISH_STATUSES],
    ]);
    return rows.rows.map(toRunUsageRecord);
  }
}
