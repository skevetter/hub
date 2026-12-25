import type { ExecutionUsage } from "../daemons/usage-meter.js";
import type { DatabaseRuntime, QueryRow } from "../db/runtime/index.js";

export interface TriggerUsageRecord {
  triggerName: string;
  /** Runs that started an agent. */
  runs: number;
  /** How many of those runs have an agent with no reported cost. */
  runsWithoutCost: number;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
}

export interface AgentUsageStore {
  /** Replaces what is kept for the execution. */
  record(executionId: string, usage: ExecutionUsage): Promise<void>;
  /** Agent usage of the organization's runs created since `since`, one row per trigger name. */
  byTrigger(organizationId: string, since: Date): Promise<TriggerUsageRecord[]>;
}

/** A run counts once, and is missing a cost when any of its agents reported none. */
const USAGE_BY_TRIGGER = `with per_run as (
    select run.id, run.configured_trigger_name as trigger_name,
      bool_or((execution.usage->>'costUsd') is null) as without_cost,
      sum((execution.usage->>'inputTokens')::numeric) as input_tokens,
      sum((execution.usage->>'cachedInputTokens')::numeric) as cached_input_tokens,
      sum((execution.usage->>'outputTokens')::numeric) as output_tokens,
      sum((execution.usage->>'costUsd')::numeric) as cost_usd
    from trigger_runs run
    join workflow_step_runs step on step.trigger_run_id = run.id
    join agent_executions execution on execution.id = step.agent_execution_id
    where run.organization_id = $1 and run.created_at >= $2
    group by run.id
  )
  select trigger_name, count(*) as runs,
    count(*) filter (where without_cost) as runs_without_cost,
    sum(input_tokens) as input_tokens, sum(cached_input_tokens) as cached_input_tokens,
    sum(output_tokens) as output_tokens, sum(cost_usd) as cost_usd
  from per_run
  group by trigger_name
  order by sum(cost_usd) desc nulls last, count(*) desc, trigger_name`;

interface TriggerUsageRow extends QueryRow {
  trigger_name: string;
  runs: string;
  runs_without_cost: string;
  input_tokens: string | null;
  cached_input_tokens: string | null;
  output_tokens: string | null;
  cost_usd: string | null;
}

function toTriggerUsageRecord(row: TriggerUsageRow): TriggerUsageRecord {
  const number = (value: string | null) => (value === null ? null : Number(value));
  return {
    triggerName: row.trigger_name,
    runs: Number(row.runs),
    runsWithoutCost: Number(row.runs_without_cost),
    inputTokens: number(row.input_tokens),
    cachedInputTokens: number(row.cached_input_tokens),
    outputTokens: number(row.output_tokens),
    costUsd: number(row.cost_usd),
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

  async byTrigger(organizationId: string, since: Date): Promise<TriggerUsageRecord[]> {
    const rows = await this.runtime.query<TriggerUsageRow>(USAGE_BY_TRIGGER, [
      organizationId,
      since,
    ]);
    return rows.rows.map(toTriggerUsageRecord);
  }
}
