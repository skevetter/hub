import { notATestDelivery } from "../reruns/delivery.js";
import { modelCallSentence } from "../run-timeline/model-call-failure.js";
import type { DatabaseRuntime, QueryRow } from "../db/runtime/index.js";
import {
  alertDestinationSchema,
  type AlertDestination,
  type TriggerAlertSetting,
} from "./destination.js";
import type { AlertKind, AlertSubject, EventKind } from "./message.js";
import {
  dailySummarySchema,
  readDailySummary,
  type DailySummary,
  type SummarySettings,
} from "./summary.js";

export interface AlertDelivery {
  id: string;
  organizationId: string;
  attempts: number;
  subject: AlertSubject;
  /** Read when claimed, so a corrected address also gets the retries. Undefined once turned off. */
  destination: AlertDestination | undefined;
}

export interface AlertFailure {
  at: Date;
  message: string;
}

/** One attempt at a delivery: a later claim of the same row counts past it. */
export type Claim = Pick<AlertDelivery, "id" | "attempts">;

export interface AlertWindows {
  /** Nothing older than this is queued, which lets old delivery rows be removed. */
  since: Date;
  /** A permission request older than this has not been answered in time. */
  permissionBefore: Date;
  /** A daemon disconnected before this is offline, not reconnecting. */
  offlineBefore: Date;
}

export interface DueSummary {
  organizationId: string;
  settings: SummarySettings;
  dueAt: Date;
}

export interface ProjectDestination {
  destination: AlertDestination;
  organizationSlug: string;
  organizationName: string;
}

export interface AlertStore {
  /** Where the alerts of the trigger which owns the project go. Undefined when nowhere. */
  readProjectDestination(
    organizationId: string,
    projectId: string,
  ): Promise<ProjectDestination | undefined>;
  readSummarySettings(organizationId: string): Promise<SummarySettings | undefined>;
  /**
   * Does nothing without a destination. `nextAt` applies when the summary is turned on or its
   * time changes; otherwise the one already due stays.
   */
  saveSummarySettings(
    organizationId: string,
    settings: SummarySettings,
    nextAt: Date,
  ): Promise<boolean>;
  readSummary(organizationId: string, now: Date): Promise<DailySummary>;
  dueSummaries(now: Date): Promise<DueSummary[]>;
  /**
   * Moves a due summary on to `nextAt` and queues it, in one step, so it is sent once. Without a
   * summary the day is skipped.
   */
  claimSummary(due: DueSummary, nextAt: Date, summary: DailySummary | undefined): Promise<void>;
  readDestination(organizationId: string): Promise<AlertDestination | undefined>;
  /** Undefined turns the organization's alerts off. */
  saveDestination(
    organizationId: string,
    destination: AlertDestination | undefined,
    now: Date,
  ): Promise<void>;
  readTriggerSetting(organizationId: string, triggerId: string): Promise<TriggerAlertSetting>;
  saveTriggerSetting(
    organizationId: string,
    triggerId: string,
    setting: TriggerAlertSetting,
    now: Date,
  ): Promise<void>;
  lastFailure(organizationId: string): Promise<AlertFailure | undefined>;
  /** Queues one delivery for each new failure, permission wait and offline daemon. */
  enqueue(windows: AlertWindows): Promise<void>;
  claim(now: Date, leaseMs: number): Promise<AlertDelivery | undefined>;
  markDelivered(claim: Claim, now: Date): Promise<void>;
  markRetry(claim: Claim, retry: { at: Date; error: string }, now: Date): Promise<void>;
  markAbandoned(claim: Claim, error: string | null, now: Date): Promise<void>;
  prune(before: Date): Promise<void>;
}

interface DestinationRow extends QueryRow {
  destination: unknown;
}

interface DeliveryRow extends QueryRow {
  id: string;
  organization_id: string;
  attempts: number;
  kind: AlertKind;
  subject_id: string;
  name: string;
  organization_slug: string;
  organization_name: string;
  destination: unknown;
  detail: string | null;
  failure_reason: string | null;
  payload: unknown;
}

interface SummaryRow extends QueryRow {
  organization_id: string;
  summary_enabled: boolean;
  summary_time: string;
  summary_timezone: string;
  summary_next_at: Date;
}

function subjectOf(row: DeliveryRow): AlertSubject {
  const organization = {
    organizationSlug: row.organization_slug,
    organizationName: row.organization_name,
  };
  if (row.kind === "daily_summary") {
    return { kind: row.kind, summary: dailySummarySchema.parse(row.payload), ...organization };
  }
  const kind: EventKind = row.kind;
  const detail = modelCallSentence(row.failure_reason) ?? row.detail;
  return {
    kind,
    subjectId: row.subject_id,
    name: row.name,
    ...organization,
    ...(detail === null || detail === "" ? {} : { detail }),
  };
}

/** The trigger's own destination when it has a setting, else the organization's. */
const DESTINATIONS = `
  join organization org on org.id = r.organization_id
  left join organization_triggers t
    on t.organization_id = r.organization_id and t.runtime_project_id = r.project_id
  left join alert_settings s on s.organization_id = r.organization_id
  left join trigger_alert_settings o on o.trigger_id = t.id`;
// A test run raises no alert: whoever started it is watching it.
const RUN_DESTINATIONS = `
  join provider_event_receipts receipt
    on receipt.id = r.provider_event_receipt_id and ${notATestDelivery("receipt.delivery_id")}
  ${DESTINATIONS}`;
const EFFECTIVE_DESTINATION = `case when o.trigger_id is null then s.destination else o.destination end`;
const EFFECTIVE_SINCE = `case when o.trigger_id is null then s.enabled_at else o.enabled_at end`;
const TRIGGER_NAME = `coalesce(t.deleted_name, t.name, r.configured_trigger_name)`;

export class AlertRepository implements AlertStore {
  constructor(private readonly runtime: DatabaseRuntime) {}

  async readDestination(organizationId: string): Promise<AlertDestination | undefined> {
    const { rows } = await this.runtime.query<DestinationRow>(
      "select destination from alert_settings where organization_id = $1",
      [organizationId],
    );
    return rows[0] === undefined ? undefined : alertDestinationSchema.parse(rows[0].destination);
  }

  async readProjectDestination(
    organizationId: string,
    projectId: string,
  ): Promise<ProjectDestination | undefined> {
    const { rows } = await this.runtime.query<
      DestinationRow & { organization_slug: string; organization_name: string }
    >(
      `select org.slug as organization_slug, org.name as organization_name,
              ${EFFECTIVE_DESTINATION} as destination
         from organization org
         left join organization_triggers t
           on t.organization_id = org.id and t.runtime_project_id = $2
         left join alert_settings s on s.organization_id = org.id
         left join trigger_alert_settings o on o.trigger_id = t.id
        where org.id = $1`,
      [organizationId, projectId],
    );
    const row = rows[0];
    const destination = alertDestinationSchema.safeParse(row?.destination);
    return row === undefined || !destination.success
      ? undefined
      : {
          destination: destination.data,
          organizationSlug: row.organization_slug,
          organizationName: row.organization_name,
        };
  }

  async saveDestination(
    organizationId: string,
    destination: AlertDestination | undefined,
    now: Date,
  ): Promise<void> {
    if (destination === undefined) {
      await this.runtime.query("delete from alert_settings where organization_id = $1", [
        organizationId,
      ]);
      return;
    }
    // enabled_at keeps its first value, so a new address does not skip what happened meanwhile.
    await this.runtime.query(
      `insert into alert_settings (organization_id, destination, enabled_at, updated_at)
       values ($1, $2::jsonb, $3, $3)
       on conflict (organization_id)
       do update set destination = excluded.destination, updated_at = excluded.updated_at`,
      [organizationId, JSON.stringify(destination), now],
    );
  }

  async readTriggerSetting(
    organizationId: string,
    triggerId: string,
  ): Promise<TriggerAlertSetting> {
    const { rows } = await this.runtime.query<DestinationRow>(
      "select destination from trigger_alert_settings where trigger_id = $1 and organization_id = $2",
      [triggerId, organizationId],
    );
    const row = rows[0];
    if (row === undefined) return { mode: "inherit" };
    return row.destination === null
      ? { mode: "off" }
      : { mode: "custom", destination: alertDestinationSchema.parse(row.destination) };
  }

  async saveTriggerSetting(
    organizationId: string,
    triggerId: string,
    setting: TriggerAlertSetting,
    now: Date,
  ): Promise<void> {
    if (setting.mode === "inherit") {
      await this.runtime.query(
        "delete from trigger_alert_settings where trigger_id = $1 and organization_id = $2",
        [triggerId, organizationId],
      );
      return;
    }
    await this.runtime.query(
      `insert into trigger_alert_settings
         (trigger_id, organization_id, destination, enabled_at, updated_at)
       values ($1, $2, $3::jsonb, $4, $4)
       on conflict (trigger_id) do update set
         destination = excluded.destination,
         updated_at = excluded.updated_at,
         enabled_at = case when trigger_alert_settings.destination is null
           then excluded.enabled_at else trigger_alert_settings.enabled_at end`,
      [
        triggerId,
        organizationId,
        setting.mode === "off" ? null : JSON.stringify(setting.destination),
        now,
      ],
    );
  }

  async readSummarySettings(organizationId: string): Promise<SummarySettings | undefined> {
    const { rows } = await this.runtime.query<SummaryRow>(
      `select summary_enabled, summary_time, summary_timezone from alert_settings
        where organization_id = $1 and summary_time is not null`,
      [organizationId],
    );
    const row = rows[0];
    return row === undefined
      ? undefined
      : { enabled: row.summary_enabled, time: row.summary_time, timezone: row.summary_timezone };
  }

  async saveSummarySettings(
    organizationId: string,
    { enabled, time, timezone }: SummarySettings,
    nextAt: Date,
  ): Promise<boolean> {
    const { rows } = await this.runtime.query(
      `update alert_settings set
         summary_next_at = case
           when not $2::boolean then null
           when summary_enabled and summary_time = $3 and summary_timezone = $4
             then summary_next_at
           else $5::timestamptz end,
         summary_enabled = $2, summary_time = $3, summary_timezone = $4
       where organization_id = $1
       returning organization_id`,
      [organizationId, enabled, time, timezone, nextAt],
    );
    return rows.length > 0;
  }

  async readSummary(organizationId: string, now: Date): Promise<DailySummary> {
    return readDailySummary(this.runtime, organizationId, now);
  }

  async dueSummaries(now: Date): Promise<DueSummary[]> {
    const { rows } = await this.runtime.query<SummaryRow>(
      `select organization_id, summary_enabled, summary_time, summary_timezone, summary_next_at
         from alert_settings
        where summary_enabled and summary_next_at <= $1
        order by summary_next_at`,
      [now],
    );
    return rows.map((row) => ({
      organizationId: row.organization_id,
      settings: { enabled: true, time: row.summary_time, timezone: row.summary_timezone },
      dueAt: row.summary_next_at,
    }));
  }

  async claimSummary(
    { organizationId, dueAt }: DueSummary,
    nextAt: Date,
    summary: DailySummary | undefined,
  ): Promise<void> {
    await this.runtime.transaction(async (client) => {
      const claimed = await client.query(
        `update alert_settings set summary_next_at = $3
          where organization_id = $1 and summary_enabled and summary_next_at = $2
          returning organization_id`,
        [organizationId, dueAt, nextAt],
      );
      if (claimed.rows.length === 0 || summary === undefined) return;
      await client.query(
        `insert into alert_deliveries
           (organization_id, dedupe_key, kind, subject_id, name, payload)
         values ($1, $2, 'daily_summary', gen_random_uuid(), 'Daily summary', $3::jsonb)
         on conflict (organization_id, dedupe_key) do nothing`,
        [organizationId, `summary:${dueAt.toISOString()}`, JSON.stringify(summary)],
      );
    });
  }

  async lastFailure(organizationId: string): Promise<AlertFailure | undefined> {
    // Only the newest settled or retrying delivery counts: a later success clears the warning.
    const { rows } = await this.runtime.query<{ at: Date; message: string | null }>(
      `select coalesce(delivered_at, attempted_at) as at, last_error as message
         from alert_deliveries
        where organization_id = $1 and attempted_at is not null
        order by attempted_at desc limit 1`,
      [organizationId],
    );
    const row = rows[0];
    return row === undefined || row.message === null
      ? undefined
      : { at: row.at, message: row.message };
  }

  async enqueue({ since, permissionBefore, offlineBefore }: AlertWindows): Promise<void> {
    await this.runtime.query(
      `insert into alert_deliveries
         (organization_id, dedupe_key, kind, subject_id, trigger_id, name)
       select r.organization_id, 'run:' || r.id,
              case r.status when 'failed' then 'run_failed' else 'run_timed_out' end,
              r.id, t.id, ${TRIGGER_NAME}
         from trigger_runs r ${RUN_DESTINATIONS}
        where r.status in ('failed', 'timed_out')
          and r.completed_at >= $1
          and ${EFFECTIVE_DESTINATION} is not null
          and r.completed_at >= ${EFFECTIVE_SINCE}
       on conflict (organization_id, dedupe_key) do nothing`,
      [since],
    );
    await this.runtime.query(
      `insert into alert_deliveries
         (organization_id, dedupe_key, kind, subject_id, trigger_id, name)
       select r.organization_id, 'permission:' || r.id || ':' || e.seq, 'run_needs_permission',
              r.id, t.id, ${TRIGGER_NAME}
         from trigger_runs r ${RUN_DESTINATIONS}
         join run_timeline_events e
           on e.trigger_run_id = r.id and e.kind = 'permission_requested'
        where r.status = 'running'
          and e.at >= $1 and e.at <= $2
          and ${EFFECTIVE_DESTINATION} is not null
          and e.at >= ${EFFECTIVE_SINCE}
          and not exists (
            select 1 from run_timeline_events later
             where later.trigger_run_id = e.trigger_run_id and later.step_id = e.step_id
               and later.seq > e.seq
               and later.kind in
                 ('permission_resolved', 'turn_ended', 'turn_failed', 'turn_canceled', 'step_finished'))
       on conflict (organization_id, dedupe_key) do nothing`,
      [since, permissionBefore],
    );
    await this.enqueueApprovals(since);
    await this.enqueueLimits(since);
    await this.runtime.query(
      `insert into alert_deliveries (organization_id, dedupe_key, kind, subject_id, name)
       select d.organization_id,
              'daemon:' || d.id || ':' || extract(epoch from d.disconnected_at),
              'daemon_offline', d.id, d.slug
         from daemons d
         join alert_settings s on s.organization_id = d.organization_id
        where d.status = 'active' and d.presence = 'offline'
          and d.disconnected_at >= $1 and d.disconnected_at <= $2
          and d.disconnected_at >= s.enabled_at
       on conflict (organization_id, dedupe_key) do nothing`,
      [since, offlineBefore],
    );
  }

  /** One alert for each pause, and one a day for a trigger which a daily limit holds back. */
  private async enqueueLimits(since: Date): Promise<void> {
    await this.runtime.query(
      `insert into alert_deliveries
         (organization_id, dedupe_key, kind, subject_id, trigger_id, name)
       select r.organization_id, 'pause:' || r.pause_id, 'trigger_paused', t.id, t.id, t.name
         from (select p.id as pause_id, p.project_id, p.paused_at, project.organization_id
                 from trigger_pauses p join projects project on project.id = p.project_id
                where p.resumed_at is null and p.paused_at >= $1) r ${DESTINATIONS}
        where t.id is not null
          and ${EFFECTIVE_DESTINATION} is not null
          and r.paused_at >= ${EFFECTIVE_SINCE}
       on conflict (organization_id, dedupe_key) do nothing`,
      [since],
    );
    await this.runtime.query(
      `insert into alert_deliveries
         (organization_id, dedupe_key, kind, subject_id, trigger_id, name)
       select distinct on (t.id) r.organization_id, 'limit:' || r.id, 'trigger_limit_reached',
              t.id, t.id, t.name
         from trigger_runs r ${RUN_DESTINATIONS}
        where r.status = 'rejected'
          and r.rejection ->> 'code' in ('daily_cost_limit', 'daily_run_limit')
          and r.completed_at >= $1
          and t.id is not null
          and ${EFFECTIVE_DESTINATION} is not null
          and r.completed_at >= ${EFFECTIVE_SINCE}
          and not exists (
            select 1 from alert_deliveries earlier
             where earlier.kind = 'trigger_limit_reached' and earlier.trigger_id = t.id
               and earlier.created_at > r.completed_at - interval '24 hours')
        order by t.id, r.completed_at
       on conflict (organization_id, dedupe_key) do nothing`,
      [since],
    );
  }

  private async enqueueApprovals(since: Date): Promise<void> {
    await this.runtime.query(
      `insert into alert_deliveries
         (organization_id, dedupe_key, kind, subject_id, trigger_id, name)
       select r.organization_id, 'approval:' || step.id, 'run_needs_approval',
              r.id, t.id, ${TRIGGER_NAME}
         from trigger_runs r ${RUN_DESTINATIONS}
         join workflow_step_runs step on step.trigger_run_id = r.id
        where r.status = 'running'
          and step.status = 'running' and step.agent_execution_id is null
          and step.output ->> 'wait' = 'approval'
          and step.started_at >= $1
          and ${EFFECTIVE_DESTINATION} is not null
          and step.started_at >= ${EFFECTIVE_SINCE}
       on conflict (organization_id, dedupe_key) do nothing`,
      [since],
    );
  }

  async claim(now: Date, leaseMs: number): Promise<AlertDelivery | undefined> {
    const { rows } = await this.runtime.query<DeliveryRow>(
      `with claimed as (
         update alert_deliveries
            set attempts = attempts + 1, lease_expires_at = $2
          where id = (
            select id from alert_deliveries
             where delivered_at is null and abandoned_at is null
               and (next_attempt_at is null or next_attempt_at <= $1)
               and (lease_expires_at is null or lease_expires_at <= $1)
             order by created_at, id
             for update skip locked
             limit 1)
         returning *)
       select c.id, c.organization_id, c.attempts, c.kind, c.subject_id, c.name, c.payload,
              org.slug as organization_slug, org.name as organization_name,
              r.failure_reason,
              coalesce(
                (select step.output ->> 'message' from workflow_step_runs step
                  where c.kind = 'run_needs_approval' and step.trigger_run_id = c.subject_id
                    and c.dedupe_key = 'approval:' || step.id),
                case when c.kind = 'run_timed_out'
                  and r.failure_reason like 'daemon % was offline until the deadline'
                  then r.failure_reason end
              ) as detail,
              ${EFFECTIVE_DESTINATION} as destination
         from claimed c
         join organization org on org.id = c.organization_id
         left join trigger_runs r on r.id = c.subject_id and c.kind in ('run_failed', 'run_timed_out')
         left join alert_settings s on s.organization_id = c.organization_id
         left join trigger_alert_settings o on o.trigger_id = c.trigger_id`,
      [now, new Date(now.getTime() + leaseMs)],
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    const destination = alertDestinationSchema.safeParse(row.destination);
    return {
      id: row.id,
      organizationId: row.organization_id,
      attempts: row.attempts,
      destination: destination.success ? destination.data : undefined,
      subject: subjectOf(row),
    };
  }

  async markDelivered({ id, attempts }: Claim, now: Date): Promise<void> {
    await this.runtime.query(
      `update alert_deliveries
          set delivered_at = $3, attempted_at = $3, last_error = null, lease_expires_at = null
        where id = $1 and attempts = $2`,
      [id, attempts, now],
    );
  }

  async markRetry(
    { id, attempts }: Claim,
    retry: { at: Date; error: string },
    now: Date,
  ): Promise<void> {
    await this.runtime.query(
      `update alert_deliveries
          set next_attempt_at = $3, last_error = $4, attempted_at = $5, lease_expires_at = null
        where id = $1 and attempts = $2`,
      [id, attempts, retry.at, retry.error, now],
    );
  }

  async markAbandoned({ id, attempts }: Claim, error: string | null, now: Date): Promise<void> {
    await this.runtime.query(
      `update alert_deliveries
          set abandoned_at = $3, last_error = $4::text, lease_expires_at = null,
              attempted_at = case when $4::text is null then attempted_at else $3 end
        where id = $1 and attempts = $2`,
      [id, attempts, now, error],
    );
  }

  async prune(before: Date): Promise<void> {
    await this.runtime.query("delete from alert_deliveries where created_at < $1", [before]);
  }
}
