import type { DatabaseRuntime, QueryRow } from "../db/runtime/index.js";
import { PERMISSION_REQUIRED_PREFIX } from "../daemons/permission-wait.js";
import { notATestDelivery } from "../reruns/delivery.js";

/** One trigger's runs: its own project, under the names its events record them with. */
export interface LimitedTrigger {
  projectId: string;
  runNames: readonly string[];
}

export interface LimitUsage {
  /** Runs accepted in the window. */
  runs: number;
  /** How many of them have an agent with no reported cost and no estimate: it counts as nothing. */
  runsWithoutCost: number;
  /** What agents reported. */
  costUsd: number;
  /** Counted on top of `costUsd` for runs stopped before their cost was reported. Never a bill. */
  estimatedUsd: number;
  estimatedRuns: number;
}

export interface TriggerPause {
  id: string;
  failures: number;
  pausedAt: Date;
}

/** Names the pause of one trigger, under one configuration revision. */
export interface PauseKey {
  projectId: string;
  scope: string;
  revisionId: string;
}

export interface PauseRequest extends PauseKey {
  runNames: readonly string[];
  /** How many of the newest finished runs have to have not finished. */
  failures: number;
}

export interface LimitsStore {
  /** `runCostUsd`, the trigger's limit for one run, is what a stopped run is estimated at. */
  usage(trigger: LimitedTrigger, since: Date, runCostUsd?: number): Promise<LimitUsage>;
  /** What one run's agents have reported spending. */
  runCost(runId: string): Promise<number>;
  /** When the last of the run's agents finished whose turn has not reported its end yet. */
  unreportedSince(runId: string): Promise<Date | undefined>;
  openPause(key: PauseKey): Promise<TriggerPause | undefined>;
  /** Pauses the trigger when its streak calls for it. True only for the call that paused it. */
  pauseIfFailing(request: PauseRequest): Promise<boolean>;
  /** True when there was an open pause to end. */
  resume(key: PauseKey & { resumedBy: string }): Promise<boolean>;
}

interface UsageRow extends QueryRow {
  runs: number;
  runs_without_cost: number;
  cost_usd: number;
  estimated_usd: number;
  estimated_runs: number;
}

interface PauseRow extends QueryRow {
  id: string;
  failures: number;
  paused_at: Date;
}

/** The query counts over every run, so it always has a row. */
function limitUsage(row: UsageRow | undefined): LimitUsage {
  if (row === undefined) throw new Error("the limit usage query returned no row");
  return {
    runs: row.runs,
    runsWithoutCost: row.runs_without_cost,
    costUsd: row.cost_usd,
    estimatedUsd: row.estimated_usd,
    estimatedRuns: row.estimated_runs,
  };
}

export class LimitsRepository implements LimitsStore {
  constructor(private readonly runtime: DatabaseRuntime) {}

  async usage(
    { projectId, runNames }: LimitedTrigger,
    since: Date,
    runCostUsd?: number,
  ): Promise<LimitUsage> {
    // Claude on Paseo reports no cost for a turn Hub interrupts, as it does for an unanswered
    // permission request. Such a run counts as `run_cost_usd`, or else as the costliest run of the
    // window which reported a cost. With neither, its cost stays unknown.
    const { rows } = await this.runtime.query<UsageRow>(
      `with per_run as (
         select run.id,
           bool_or(execution.id is not null and (execution.usage->>'costUsd') is null) as without_cost,
           bool_or((execution.usage->>'costUsd') is null
             and execution.launch_intent->'agent'->>'provider' = 'claude'
             and starts_with(execution.result->>'reason', $5)) as stopped,
           sum((execution.usage->>'costUsd')::numeric) as cost_usd
         from trigger_runs run
         left join workflow_step_runs step on step.trigger_run_id = run.id
         left join agent_executions execution on execution.id = step.agent_execution_id
         where run.project_id = $1 and run.created_at > $3
           and run.configured_trigger_name = any($2::text[]) and run.outcome = 'accepted'
         group by run.id
       ), estimated as (
         select without_cost, cost_usd,
           case when stopped then greatest(
             coalesce($4::numeric, (select max(cost_usd) from per_run)) - coalesce(cost_usd, 0), 0)
           end as estimate_usd
         from per_run
       )
       select count(*)::int as runs,
         count(*) filter (where without_cost and coalesce(estimate_usd, 0) = 0)::int
           as runs_without_cost,
         coalesce(sum(cost_usd), 0)::float8 as cost_usd,
         coalesce(sum(estimate_usd), 0)::float8 as estimated_usd,
         count(*) filter (where estimate_usd > 0)::int as estimated_runs
       from estimated`,
      [projectId, [...runNames], since, runCostUsd ?? null, PERMISSION_REQUIRED_PREFIX],
    );
    return limitUsage(rows[0]);
  }

  async runCost(runId: string): Promise<number> {
    const { rows } = await this.runtime.query<{ cost_usd: number }>(
      `select coalesce(sum((execution.usage->>'costUsd')::numeric), 0)::float8 as cost_usd
       from workflow_step_runs step
       join agent_executions execution on execution.id = step.agent_execution_id
       where step.trigger_run_id = $1`,
      [runId],
    );
    return rows[0]?.cost_usd ?? 0;
  }

  async unreportedSince(runId: string): Promise<Date | undefined> {
    const { rows } = await this.runtime.query<{ completed_at: Date | null }>(
      `select max(execution.completed_at) as completed_at
       from workflow_step_runs step
       join agent_executions execution on execution.id = step.agent_execution_id
       where step.trigger_run_id = $1 and execution.daemon_agent_id is not null
         and execution.usage->'meter'->>'turnEnded' is distinct from 'true'`,
      [runId],
    );
    return rows[0]?.completed_at ?? undefined;
  }

  async openPause({ projectId, scope, revisionId }: PauseKey): Promise<TriggerPause | undefined> {
    const { rows } = await this.runtime.query<PauseRow>(
      `select id, failures, paused_at from trigger_pauses
       where project_id = $1 and trigger_name = $2 and configuration_revision_id = $3
         and resumed_at is null`,
      [projectId, scope, revisionId],
    );
    const row = rows[0];
    return row === undefined
      ? undefined
      : { id: row.id, failures: row.failures, pausedAt: row.paused_at };
  }

  async pauseIfFailing(request: PauseRequest): Promise<boolean> {
    const { projectId, scope, revisionId, runNames, failures } = request;
    // The same clock as a run's completion, which a pause and a resume are compared with.
    const now = new Date();
    return this.runtime.transaction(async (client) => {
      // Only the active configuration is paused: a run of an older one says nothing about it.
      const active = await client.query(
        "select 1 from projects where id = $1 and active_configuration_revision_id = $2",
        [projectId, revisionId],
      );
      if (active.rows.length === 0) return false;
      // A pause left from before the trigger was saved ended then.
      await client.query(
        `update trigger_pauses set resumed_at = $4, resumed_by = 'saved'
         where project_id = $1 and trigger_name = $2 and configuration_revision_id <> $3
           and resumed_at is null`,
        [projectId, scope, revisionId, now],
      );
      // Runs which finished before the last resume are answered for. A canceled, rejected or test
      // run neither breaks the streak nor adds to it.
      const inserted = await client.query(
        `insert into trigger_pauses
           (project_id, trigger_name, configuration_revision_id, failures, paused_at)
         select $1::uuid, $2::text, $3::uuid, $5::int, $6::timestamptz
         where (
           select count(*) = $5::int and bool_and(newest.status <> 'succeeded')
           from (
             select run.status from trigger_runs run
             join provider_event_receipts receipts on receipts.id = run.provider_event_receipt_id
             where run.project_id = $1 and run.configured_trigger_name = any($4::text[])
               and run.configuration_revision_id = $3
               and run.status in ('succeeded', 'failed', 'timed_out')
               and ${notATestDelivery("receipts.delivery_id")}
               and run.completed_at > coalesce(
                 (select max(resumed_at) from trigger_pauses
                  where project_id = $1 and trigger_name = $2),
                 '-infinity')
             order by run.completed_at desc
             limit $5::int
           ) newest
         )
         on conflict (project_id, trigger_name) where resumed_at is null do nothing
         returning id`,
        [projectId, scope, revisionId, [...runNames], failures, now],
      );
      return inserted.rows.length > 0;
    });
  }

  async resume({
    projectId,
    scope,
    revisionId,
    resumedBy,
  }: PauseKey & { resumedBy: string }): Promise<boolean> {
    const { rows } = await this.runtime.query(
      `update trigger_pauses set resumed_at = $4, resumed_by = $5
       where project_id = $1 and trigger_name = $2 and configuration_revision_id = $3
         and resumed_at is null
       returning id`,
      [projectId, scope, revisionId, new Date(), resumedBy],
    );
    return rows.length > 0;
  }
}
