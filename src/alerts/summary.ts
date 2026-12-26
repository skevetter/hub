import { notSkipped } from "../triggers/run-status.js";
import { z } from "zod";
import type { QueryHandle, QueryRow } from "../db/runtime/index.js";
import { testOf } from "../reruns/delivery.js";
import { nextOccurrence, timezoneSchema } from "../triggers/schedule/recurrence.js";
import { listRunsAwaitingApproval } from "../workflows/wait-queries.js";

const DAY_MS = 24 * 60 * 60_000;

export const DEFAULT_SUMMARY_TIME = "08:00";

export const summarySettingsSchema = z.object({
  enabled: z.boolean(),
  time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u, "Use a time such as 08:00."),
  timezone: timezoneSchema,
});
export type SummarySettings = z.infer<typeof summarySettingsSchema>;

/** The next time the local clock reads the summary's time, as a daily schedule trigger counts it. */
export function nextSummaryAt({ time, timezone }: SummarySettings, after: Date): Date {
  const [hour, minute] = time.split(":").map(Number);
  const next = nextOccurrence(
    {
      timezone,
      start: "1970-01-01T00:00:00",
      rule: `FREQ=DAILY;BYHOUR=${String(hour)};BYMINUTE=${String(minute)};BYSECOND=0`,
    },
    after,
  );
  if (next === null) throw new Error("A daily summary always has a next time");
  return next;
}

const count = z.number().int().nonnegative();

/** What the Hub did in the 24 hours before one moment. Kept with the delivery, so retries agree. */
export const dailySummarySchema = z.object({
  runs: z.object({
    total: count,
    finished: count,
    didNotFinish: count,
    rejected: count,
    canceled: count,
    running: count,
  }),
  testRuns: count,
  costUsd: z.number().nonnegative(),
  runsWithoutCost: count,
  didNotFinish: z.array(z.object({ trigger: z.string(), runs: count })),
  topSpend: z.array(z.object({ trigger: z.string(), runs: count, costUsd: z.number() })),
  approvalsWaiting: count,
  pausedTriggers: z.array(z.string()),
  daemons: z.array(
    z.object({ name: z.string(), online: z.boolean(), offlineSince: z.string().nullable() }),
  ),
});
export type DailySummary = z.infer<typeof dailySummarySchema>;

interface RunRow extends QueryRow {
  id: string;
  trigger_name: string;
  delivery_id: string;
  status: string;
  without_cost: boolean;
  cost_usd: number;
}

const RUNS = `
  select run.id, coalesce(t.deleted_name, t.name, run.configured_trigger_name) as trigger_name,
    receipt.delivery_id, run.status,
    coalesce(bool_or(execution.id is not null and (execution.usage->>'costUsd') is null), false)
      as without_cost,
    coalesce(sum((execution.usage->>'costUsd')::numeric), 0)::float8 as cost_usd
  from trigger_runs run
  join provider_event_receipts receipt on receipt.id = run.provider_event_receipt_id
  left join organization_triggers t
    on t.organization_id = run.organization_id and t.runtime_project_id = run.project_id
  left join workflow_step_runs step on step.trigger_run_id = run.id
  left join agent_executions execution on execution.id = step.agent_execution_id
  where run.organization_id = $1 and run.created_at > $2 and run.created_at <= $3
    and ${notSkipped("run.rejection")}
  group by run.id, t.deleted_name, t.name, receipt.delivery_id`;

interface TriggerTotals {
  trigger: string;
  runs: number;
  didNotFinish: number;
  costUsd: number;
}

function tally(rows: readonly RunRow[]) {
  const runs = { total: 0, finished: 0, didNotFinish: 0, rejected: 0, canceled: 0, running: 0 };
  const byTrigger = new Map<string, TriggerTotals>();
  let testRuns = 0;
  let costUsd = 0;
  let runsWithoutCost = 0;
  for (const row of rows) {
    const totals = byTrigger.get(row.trigger_name) ?? {
      trigger: row.trigger_name,
      runs: 0,
      didNotFinish: 0,
      costUsd: 0,
    };
    byTrigger.set(row.trigger_name, totals);
    // A test run costs money like any other, but says nothing about how the triggers are doing.
    totals.runs += 1;
    totals.costUsd += row.cost_usd;
    costUsd += row.cost_usd;
    if (row.without_cost) runsWithoutCost += 1;
    if (testOf(row.delivery_id) !== undefined) {
      testRuns += 1;
      continue;
    }
    runs.total += 1;
    const outcome = outcomeOf(row.status);
    runs[outcome] += 1;
    if (outcome === "didNotFinish") totals.didNotFinish += 1;
  }
  const triggers = [...byTrigger.values()];
  const didNotFinish = triggers
    .filter((totals) => totals.didNotFinish > 0)
    .sort((a, b) => b.didNotFinish - a.didNotFinish || a.trigger.localeCompare(b.trigger))
    .map((totals) => ({ trigger: totals.trigger, runs: totals.didNotFinish }));
  const topSpend = triggers
    .filter((totals) => totals.costUsd > 0)
    .sort((a, b) => b.costUsd - a.costUsd || a.trigger.localeCompare(b.trigger))
    .map(({ trigger, runs: started, costUsd: spent }) => ({
      trigger,
      runs: started,
      costUsd: spent,
    }));
  return { runs, testRuns, costUsd, runsWithoutCost, didNotFinish, topSpend };
}

function outcomeOf(status: string) {
  if (status === "succeeded") return "finished";
  if (status === "failed" || status === "timed_out") return "didNotFinish";
  if (status === "rejected") return "rejected";
  return status === "canceled" ? "canceled" : "running";
}

/** A pause ends when the trigger is saved, so only one on the active configuration counts. */
const PAUSED = `
  select distinct t.name
    from trigger_pauses pause
    join projects project on project.id = pause.project_id
      and project.active_configuration_revision_id = pause.configuration_revision_id
    join organization_triggers t on t.runtime_project_id = pause.project_id
   where t.organization_id = $1 and pause.resumed_at is null
     and t.enabled and t.deleted_at is null
   order by t.name`;

export async function readDailySummary(
  database: QueryHandle,
  organizationId: string,
  now: Date,
): Promise<DailySummary> {
  const [runs, approvals, paused, daemons] = await Promise.all([
    database.query<RunRow>(RUNS, [organizationId, new Date(now.getTime() - DAY_MS), now]),
    listRunsAwaitingApproval(database, organizationId),
    database.query<{ name: string }>(PAUSED, [organizationId]),
    database.query<{ slug: string; presence: string; disconnected_at: Date | null }>(
      `select slug, presence, disconnected_at from daemons
        where organization_id = $1 and status = 'active' order by slug`,
      [organizationId],
    ),
  ]);
  return {
    ...tally(runs.rows),
    approvalsWaiting: approvals.length,
    pausedTriggers: paused.rows.map((row) => row.name),
    daemons: daemons.rows.map((daemon) => ({
      name: daemon.slug,
      online: daemon.presence === "connected",
      offlineSince:
        daemon.presence === "connected" ? null : (daemon.disconnected_at?.toISOString() ?? null),
    })),
  };
}
