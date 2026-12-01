import { PROGRESS_UNSETTLED_SQL } from "../run-payload-retention/store.js";
import { and, eq, gt, sql } from "drizzle-orm";
import type { DatabaseRuntime, QueryHandle, TransactionHandle } from "../db/runtime/index.js";
import type { Locks } from "../db/runtime/locks/index.js";
import { runProgressMessages } from "../db/schema.js";
import {
  isOrdinary,
  prepareTimelineData,
  timelineBudgetExceeded,
  timelineCallIdText,
  timelineStepId,
} from "./data.js";
import { progressCooldownDecision, timelineAccountingBatchId } from "./store.js";
import type {
  AdmitProgressWriteInput,
  ProgressWriteAdmission,
  AppendRunTimelineEventInput,
  AppendRunTimelineEventResult,
  InsertRunProgressMessageInput,
  ProgressCredentialCooldown,
  RecordProgressCredentialCooldownInput,
  RecordRunTimelineDropsInput,
  RunProgressLeaseInput,
  RunProgressMessage,
  RunTimelineEvent,
  RunTimelineState,
  TimelineData,
  UpdateRunProgressMessageInput,
} from "./store.js";

type Row<T> = T & Record<string, unknown>;
type LeaseRow = Pick<RunProgressMessage, "leaseOwner" | "leaseExpiresAt" | "version" | "state">;

interface PreparedAppend {
  stepId: string;
  data: TimelineData;
  maxEvents: number;
}

function requireTimelineRow<T>(row: T | undefined, detail: string): T {
  if (row === undefined) throw new Error(`run timeline store invariant: ${detail}`);
  return row;
}

function progressLeaseLost(row: LeaseRow | undefined, input: AdmitProgressWriteInput): boolean {
  return (
    row?.leaseOwner !== input.owner ||
    row.version !== input.version ||
    row.state !== input.state ||
    row.leaseExpiresAt === null ||
    row.leaseExpiresAt <= input.now
  );
}

const STATE = `trigger_run_id as "triggerRunId", organization_id as "organizationId",
 event_count as "eventCount", byte_count as "byteCount", step_end_count as "stepEndCount",
 step_end_bytes as "stepEndBytes", step_rows_omitted as "stepRowsOmitted", dropped_count as "droppedCount",
 sealed_seq as "sealedSeq", sealed_at as "sealedAt", origin, expired_at as "expiredAt"`;
const EVENT = `trigger_run_id as "triggerRunId", organization_id as "organizationId", seq, kind, at,
 step_id as "stepId", data`;
const MESSAGE = `trigger_run_id as "triggerRunId", organization_id as "organizationId", provider, state,
 external_ref as "externalRef", version, lease_owner as "leaseOwner", lease_expires_at as "leaseExpiresAt",
 last_rendered_hash as "lastRenderedHash", last_edit_at as "lastEditAt", last_regular_attempt_at as "lastRegularAttemptAt",
 last_regular_reservation_version as "lastRegularReservationVersion", edit_count as "editCount",
 failed_edits as "failedEdits", final_failures as "finalFailures", retry_at as "retryAt",
 credential_key as "credentialKey", credential_retry_at as "credentialRetryAt", credential_rejected_until as "credentialRejectedUntil",
 settle_at as "settleAt", repeat_final as "repeatFinal", visibility, visibility_checked_at as "visibilityCheckedAt", failure,
 compensation_requested_gen as "compensationRequestedGen", compensation_done_gen as "compensationDoneGen",
 compensation_not_before as "compensationNotBefore", created_at as "createdAt", updated_at as "updatedAt"`;

const OPEN_PROGRESS_RUN = `select id from trigger_runs where id = $1
  and organization_id = $2 and payload_expiry_state is null for share`;
const PROGRESS_RETENTION_BLOCKED = `(${PROGRESS_UNSETTLED_SQL}
  or message.credential_retry_at > now() or message.credential_rejected_until > now())`;

export class RunTimelineRepository {
  constructor(
    private readonly runtime: DatabaseRuntime,
    private readonly locks: Locks,
  ) {}

  async recordRunTimelineDrops(input: RecordRunTimelineDropsInput) {
    const { organizationId, runId, count, at } = input;
    if (!Number.isSafeInteger(count) || count <= 0)
      throw new RangeError("Invalid timeline drop count");
    const batchId = timelineAccountingBatchId(input.batchId);
    return this.runtime.transaction(async (transaction) => {
      const run = await transaction.query(
        `select id from trigger_runs where id = $1 and organization_id = $2 and outcome = 'accepted' and payload_expiry_state is null for key share`,
        [runId, organizationId],
      );
      if (run.rowCount === 0) return undefined;
      await transaction.query(
        `insert into run_timeline_state (trigger_run_id, organization_id, origin) values ($1, $2, 'captured') on conflict do nothing`,
        [runId, organizationId],
      );
      const { rows } = await transaction.query<
        Row<RunTimelineState> & { accountingBatchIds: string[] | null }
      >(
        `select ${STATE}, accounting_batch_ids as "accountingBatchIds" from run_timeline_state where trigger_run_id = $1 and organization_id = $2 for update`,
        [runId, organizationId],
      );
      const state = requireTimelineRow(rows[0], "drop accounting state missing");
      if (state.expiredAt !== null) return undefined;
      if (state.accountingBatchIds?.includes(batchId))
        return this.readRecordedDrop(transaction, runId, state);
      const batchIds = (state.accountingBatchIds ?? []).slice(-15);
      batchIds.push(batchId);
      await transaction.query(
        `update run_timeline_state set dropped_count = dropped_count + $2, accounting_batch_ids = $3::text[] where trigger_run_id = $1`,
        [runId, count, batchIds],
      );
      if (state.sealedSeq !== null) return { seq: state.eventCount, inserted: false };
      const notice = await transaction.query(
        `select 1 from run_timeline_events where trigger_run_id = $1 and kind = 'truncated'`,
        [runId],
      );
      if (notice.rowCount !== 0) return { seq: state.eventCount, inserted: false };
      const seq = state.eventCount + 1;
      await transaction.query(
        `insert into run_timeline_events (trigger_run_id, organization_id, seq, kind, at, step_id, data) values ($1, $2, $3, 'truncated', $4, '', $5::jsonb)`,
        [runId, organizationId, seq, at, JSON.stringify({ dropped: state.droppedCount + count })],
      );
      await transaction.query(
        `update run_timeline_state set event_count = $2 where trigger_run_id = $1`,
        [runId, seq],
      );
      return { seq, inserted: true };
    });
  }

  private async readRecordedDrop(
    transaction: TransactionHandle,
    runId: string,
    state: RunTimelineState,
  ) {
    const notice = (
      await transaction.query<{ seq: number }>(
        `select seq from run_timeline_events where trigger_run_id = $1 and kind = 'truncated' limit 1`,
        [runId],
      )
    ).rows[0];
    return notice === undefined
      ? { seq: state.eventCount, inserted: false }
      : { seq: state.eventCount, inserted: false, noticeSeq: notice.seq };
  }

  async appendRunTimelineEvent(
    input: AppendRunTimelineEventInput,
  ): Promise<AppendRunTimelineEventResult> {
    const maxEvents = input.maxEvents ?? 500;
    if (!Number.isInteger(maxEvents) || maxEvents < 50 || maxEvents > 5000)
      throw new RangeError("Invalid timeline event limit");
    const stepId = timelineStepId(input.stepId ?? "");
    const data = prepareTimelineData(input.kind, input.data);
    return this.runtime.transaction(async (transaction) => {
      const run = await transaction.query(
        `select id from trigger_runs where id = $1 and organization_id = $2 and outcome = 'accepted' and payload_expiry_state is null for key share`,
        [input.triggerRunId, input.organizationId],
      );
      if (run.rowCount === 0) {
        const expired = await transaction.query(
          `select 1 from trigger_runs where id = $1 and organization_id = $2 and outcome = 'accepted'
           and payload_expiry_state is not null`,
          [input.triggerRunId, input.organizationId],
        );
        return expired.rowCount === 0 ? undefined : { reason: "expired" };
      }
      await transaction.query(
        `insert into run_timeline_state (trigger_run_id, organization_id, origin) values ($1, $2, $3) on conflict do nothing`,
        [input.triggerRunId, input.organizationId, input.origin],
      );
      const { rows } = await transaction.query<Row<RunTimelineState>>(
        `select ${STATE} from run_timeline_state where trigger_run_id = $1 and organization_id = $2 for update`,
        [input.triggerRunId, input.organizationId],
      );
      const state = requireTimelineRow(rows[0], "append state missing");
      if (state.expiredAt !== null) return { reason: "expired" };
      if (state.sealedSeq !== null) {
        if (isOrdinary(input.kind))
          await transaction.query(
            `update run_timeline_state set dropped_count = dropped_count + 1 where trigger_run_id = $1`,
            [input.triggerRunId],
          );
        return { reason: "sealed" };
      }
      return this.appendUnsealedTimelineEvent(transaction, input, state, {
        stepId,
        data,
        maxEvents,
      });
    });
  }

  private async appendUnsealedTimelineEvent(
    transaction: TransactionHandle,
    input: AppendRunTimelineEventInput,
    state: RunTimelineState,
    prepared: PreparedAppend,
  ): Promise<AppendRunTimelineEventResult> {
    const { stepId, data, maxEvents } = prepared;
    const duplicate = await transaction.query<{ seq: number }>(
      `select seq from run_timeline_events where trigger_run_id = $1 and kind = $2 and
        (($2 in ('run_started', 'step_started', 'step_finished', 'run_finished', 'agent_started') and step_id = $3)
         or ($2 in ('tool_started', 'tool_finished') and step_id = $3 and data->>'callId' = $4)
         or $2 = 'truncated') limit 1`,
      [input.triggerRunId, input.kind, stepId, timelineCallIdText(data)],
    );
    if (duplicate.rows[0] !== undefined) return { seq: duplicate.rows[0].seq, inserted: false };
    const notice =
      (
        await transaction.query(
          `select 1 from run_timeline_events where trigger_run_id = $1 and kind = 'truncated' limit 1`,
          [input.triggerRunId],
        )
      ).rowCount !== 0;
    if (timelineBudgetExceeded({ state, kind: input.kind, bytes: 0, maxEvents, notice })) {
      await this.drop(transaction, input, state, notice);
      return { reason: "cap" };
    }
    return this.insertTimelineEvent(transaction, input, state, { stepId, data, maxEvents, notice });
  }

  private async insertTimelineEvent(
    transaction: TransactionHandle,
    input: AppendRunTimelineEventInput,
    state: RunTimelineState,
    options: PreparedAppend & { notice: boolean },
  ): Promise<AppendRunTimelineEventResult> {
    const { stepId, data, maxEvents, notice } = options;
    if (input.kind === "run_finished") {
      await this.refreshOmitted(transaction, input.triggerRunId, state);
      data["stepRowsOmitted"] = state.stepRowsOmitted;
    }
    const prepared = prepareTimelineData(input.kind, data);
    await transaction.query("savepoint timeline_append");
    const inserted = await transaction.query<Row<RunTimelineEvent> & { bytes: number }>(
      `insert into run_timeline_events (trigger_run_id, organization_id, seq, kind, at, step_id, data) values ($1,$2,$3,$4,$5,$6,$7::jsonb) on conflict do nothing returning ${EVENT}, octet_length(data::text) as bytes`,
      [
        input.triggerRunId,
        input.organizationId,
        state.eventCount + 1,
        input.kind,
        input.at,
        stepId,
        JSON.stringify(prepared),
      ],
    );
    const event = inserted.rows[0];
    if (event === undefined) return { seq: state.eventCount, inserted: false };
    if (
      timelineBudgetExceeded({ state, kind: input.kind, bytes: event.bytes, maxEvents, notice })
    ) {
      await transaction.query("rollback to savepoint timeline_append");
      await this.drop(transaction, input, state, notice);
      return { reason: "cap" };
    }
    return this.finishTimelineAppend(transaction, input, state, event);
  }

  private async finishTimelineAppend(
    transaction: TransactionHandle,
    input: AppendRunTimelineEventInput,
    state: RunTimelineState,
    event: Pick<RunTimelineEvent, "seq"> & { bytes: number },
  ): Promise<AppendRunTimelineEventResult> {
    await transaction.query(
      `update run_timeline_state set event_count = $2,
        byte_count = byte_count + $3, step_end_count = step_end_count + $4, step_end_bytes = step_end_bytes + $5,
        sealed_seq = case when $6 then $2 else sealed_seq end, sealed_at = case when $6 then $7 else sealed_at end where trigger_run_id = $1`,
      [
        input.triggerRunId,
        event.seq,
        isOrdinary(input.kind) ? event.bytes : 0,
        input.kind === "step_finished" ? 1 : 0,
        input.kind === "step_finished" ? event.bytes : 0,
        input.kind === "run_finished",
        input.at,
      ],
    );
    if (input.kind === "step_finished" && state.stepEndCount === 99) {
      state.stepEndCount += 1;
      await this.refreshOmitted(transaction, input.triggerRunId, state);
    }
    return { seq: event.seq, inserted: true };
  }

  private async refreshOmitted(
    transaction: TransactionHandle,
    runId: string,
    state: RunTimelineState,
  ): Promise<void> {
    const { rows } = await transaction.query<{ count: number }>(
      `select count(*)::integer as count from workflow_step_runs where trigger_run_id = $1 and status in ('succeeded', 'failed', 'timed_out', 'skipped', 'canceled')`,
      [runId],
    );
    const { count } = requireTimelineRow(rows[0], "terminal step count missing");
    state.stepRowsOmitted = Math.max(state.stepRowsOmitted, count - state.stepEndCount, 0);
    await transaction.query(
      `update run_timeline_state set step_rows_omitted = $2 where trigger_run_id = $1`,
      [runId, state.stepRowsOmitted],
    );
  }

  private async drop(
    transaction: TransactionHandle,
    input: AppendRunTimelineEventInput,
    state: RunTimelineState,
    notice: boolean,
  ): Promise<void> {
    if (isOrdinary(input.kind)) {
      state.droppedCount += 1;
      await transaction.query(
        `update run_timeline_state set dropped_count = $2 where trigger_run_id = $1`,
        [input.triggerRunId, state.droppedCount],
      );
    } else if (input.kind === "step_finished")
      await this.refreshOmitted(transaction, input.triggerRunId, state);
    if (!notice) {
      const noticeData = { dropped: state.droppedCount };
      await transaction.query(
        `insert into run_timeline_events (trigger_run_id, organization_id, seq, kind, at, step_id, data) values ($1,$2,$3,'truncated',$4,'',$5::jsonb)`,
        [
          input.triggerRunId,
          input.organizationId,
          state.eventCount + 1,
          input.at,
          JSON.stringify(noticeData),
        ],
      );
      await transaction.query(
        `update run_timeline_state set event_count = event_count + 1 where trigger_run_id = $1`,
        [input.triggerRunId],
      );
    }
  }

  async listRunTimelineEvents(
    organizationId: string,
    runId: string,
    page: { afterSeq: number; limit: number },
  ): Promise<RunTimelineEvent[]> {
    return (
      await this.runtime.query<Row<RunTimelineEvent>>(
        `select ${EVENT} from run_timeline_events where organization_id = $1 and trigger_run_id = $2 and seq > $3
           and exists (select 1 from trigger_runs where id = $2 and organization_id = $1 and payload_expiry_state is null)
           order by seq limit $4`,
        [organizationId, runId, page.afterSeq, Math.max(0, Math.min(5110, page.limit))],
      )
    ).rows;
  }

  async readRunTimelineState(
    organizationId: string,
    runId: string,
  ): Promise<RunTimelineState | undefined> {
    return (
      await this.runtime.query<Row<RunTimelineState>>(
        `select ${STATE} from run_timeline_state where organization_id = $1 and trigger_run_id = $2`,
        [organizationId, runId],
      )
    ).rows[0];
  }

  async expireRunTimelines(cutoff: Date, batch: number): Promise<number> {
    return this.runtime.transaction(async (transaction) => {
      const expired = await transaction.query<{ id: string }>(
        `select run.id from trigger_runs run where run.status <> 'running' and run.completed_at < $1
        and (exists (select 1 from run_timeline_state state where state.trigger_run_id = run.id and state.expired_at is null)
          or exists (select 1 from run_progress_messages message where message.trigger_run_id = run.id))
        and not exists (select 1 from run_progress_messages message
          where message.trigger_run_id = run.id and ${PROGRESS_RETENTION_BLOCKED})
        order by run.completed_at, run.id for update of run skip locked limit $2`,
        [cutoff, Math.max(0, Math.min(500, batch))],
      );
      const lockedIds = expired.rows.map((row) => row.id);
      if (lockedIds.length === 0) return 0;
      const settled = await transaction.query<{ id: string }>(
        `select unnest as id from unnest($1::uuid[]) where not exists (
          select 1 from run_progress_messages message where message.trigger_run_id = unnest
          and ${PROGRESS_RETENTION_BLOCKED})`,
        [lockedIds],
      );
      const ids = settled.rows.map((row) => row.id);
      if (ids.length === 0) return 0;
      await transaction.query(
        `select trigger_run_id from run_timeline_state where trigger_run_id = any($1::uuid[]) order by trigger_run_id for update`,
        [ids],
      );
      await transaction.query(
        `delete from run_timeline_events where trigger_run_id = any($1::uuid[])`,
        [ids],
      );
      await transaction.query(
        `delete from run_progress_messages where trigger_run_id = any($1::uuid[])`,
        [ids],
      );
      await transaction.query(
        `update run_timeline_state set expired_at = $2, accounting_batch_ids = null where trigger_run_id = any($1::uuid[]) and expired_at is null`,
        [ids, cutoff],
      );
      return ids.length;
    });
  }

  async insertRunProgressMessageIfAbsent(
    input: InsertRunProgressMessageInput,
  ): Promise<RunProgressMessage | undefined> {
    return this.runtime.transaction(async (transaction) => {
      const run = await transaction.query(
        `select id from trigger_runs where id = $1 and organization_id = $2 and outcome = 'accepted' and payload_expiry_state is null for key share`,
        [input.triggerRunId, input.organizationId],
      );
      if (run.rowCount === 0) return undefined;
      await transaction.query(
        `insert into run_progress_messages (trigger_run_id,organization_id,provider,created_at,updated_at)
        select id, organization_id, $3, $4, $4 from trigger_runs where id = $1 and organization_id = $2 and outcome = 'accepted' and payload_expiry_state is null
        and not exists(select 1 from run_timeline_state where trigger_run_id = $1 and expired_at is not null)
        on conflict do nothing`,
        [input.triggerRunId, input.organizationId, input.provider, input.now],
      );
      return (
        await transaction.query<Row<RunProgressMessage>>(
          `select ${MESSAGE} from run_progress_messages where organization_id = $1 and trigger_run_id = $2
        and exists (select 1 from trigger_runs where id = $2 and organization_id = $1 and payload_expiry_state is null)`,
          [input.organizationId, input.triggerRunId],
        )
      ).rows[0];
    });
  }

  async findRunProgressMessage(
    organizationId: string,
    runId: string,
  ): Promise<RunProgressMessage | undefined> {
    return (
      await this.runtime.query<Row<RunProgressMessage>>(
        `select ${MESSAGE} from run_progress_messages where organization_id = $1 and trigger_run_id = $2
        and exists (select 1 from trigger_runs where id = $2 and organization_id = $1 and payload_expiry_state is null)`,
        [organizationId, runId],
      )
    ).rows[0];
  }

  async acquireRunProgressLease(
    input: RunProgressLeaseInput,
  ): Promise<RunProgressMessage | undefined> {
    return (
      await this.runtime.query<Row<RunProgressMessage>>(
        `with open_run as materialized (${OPEN_PROGRESS_RUN})
      update run_progress_messages set lease_owner = $3, lease_expires_at = $5, version = version + 1, updated_at = $4
      where trigger_run_id = $1 and organization_id = $2 and exists (select 1 from open_run) and (lease_owner is null or lease_expires_at <= $4 or lease_owner = $3) returning ${MESSAGE}`,
        [
          input.triggerRunId,
          input.organizationId,
          input.owner,
          input.now,
          new Date(input.now.getTime() + 60000),
        ],
      )
    ).rows[0];
  }

  async updateRunProgressMessage(
    input: UpdateRunProgressMessageInput,
  ): Promise<RunProgressMessage | undefined> {
    const {
      state,
      externalRef,
      lastRenderedHash,
      lastEditAt,
      lastRegularAttemptAt,
      editCount,
      failedEdits,
      finalFailures,
      retryAt,
      settleAt,
      repeatFinal,
      visibility,
      visibilityCheckedAt,
      failure,
    } = input.patch;
    const result = await this.runtime
      .drizzle()
      .update(runProgressMessages)
      .set({
        state,
        externalRef,
        lastRenderedHash,
        lastEditAt,
        lastRegularAttemptAt,
        editCount,
        failedEdits,
        finalFailures,
        retryAt,
        settleAt,
        repeatFinal,
        visibility,
        visibilityCheckedAt,
        failure,
        updatedAt: input.now,
        ...(input.releaseLease === false ? {} : { leaseOwner: null, leaseExpiresAt: null }),
      })
      .where(
        and(
          eq(runProgressMessages.triggerRunId, input.triggerRunId),
          eq(runProgressMessages.organizationId, input.organizationId),
          eq(runProgressMessages.version, input.version),
          eq(runProgressMessages.leaseOwner, input.owner),
          gt(runProgressMessages.leaseExpiresAt, input.now),
          sql`exists (select 1 from trigger_runs where id = ${input.triggerRunId}
            and organization_id = ${input.organizationId} and payload_expiry_state is null)`,
        ),
      )
      .returning();
    return result[0];
  }

  async admitProgressWrite(input: AdmitProgressWriteInput): Promise<ProgressWriteAdmission> {
    return this.runtime.transaction(async (transaction) => {
      const open = await transaction.query(OPEN_PROGRESS_RUN, [
        input.triggerRunId,
        input.organizationId,
      ]);
      if (open.rowCount === 0) return { status: "lease_lost" };
      const row = await this.lockProgressRow(transaction, input);
      if (progressLeaseLost(row, input)) return { status: "lease_lost" };
      await this.locks.withTxLock(transaction, `progress-credential:${input.key}`);
      const cooldown = progressCooldownDecision(
        await this.progressCredentialCooldown(transaction, input.key),
        input.now,
      );
      if (cooldown !== undefined) return cooldown;
      if (input.reservation !== undefined) {
        await transaction.query(
          `update run_progress_messages
           set state = case when $2 = 'create' then 'creating' else state end,
               external_ref = case when $2 = 'create' then $4::jsonb else external_ref end,
               edit_count = edit_count + case when $2 = 'regular' then 1 else 0 end,
               last_regular_attempt_at = case when $2 = 'regular' then $3::timestamptz else last_regular_attempt_at end,
               last_regular_reservation_version = case when $2 = 'regular' then version else last_regular_reservation_version end,
               updated_at = $3
           where trigger_run_id = $1
             and ($2 <> 'regular' or last_regular_reservation_version is distinct from version)`,
          [input.triggerRunId, input.reservation, input.now, input.createReference ?? null],
        );
      }
      return { status: "admitted" };
    });
  }

  async readProgressCredentialCooldown(key: string): Promise<ProgressCredentialCooldown> {
    return this.progressCredentialCooldown(this.runtime, key);
  }

  private async progressCredentialCooldown(
    query: QueryHandle,
    key: string,
  ): Promise<ProgressCredentialCooldown> {
    const result = await query.query<Row<ProgressCredentialCooldown>>(
      `select max(credential_retry_at) as "retryAt", max(credential_rejected_until) as "rejectedUntil"
       from run_progress_messages where credential_key = $1`,
      [key],
    );
    return requireTimelineRow(result.rows[0], "credential cooldown aggregate missing");
  }

  private async lockProgressRow(
    transaction: TransactionHandle,
    scope: Pick<RunProgressMessage, "triggerRunId" | "organizationId">,
  ) {
    const result = await transaction.query<Row<LeaseRow>>(
      `select lease_owner as "leaseOwner", lease_expires_at as "leaseExpiresAt", version, state
       from run_progress_messages where trigger_run_id = $1 and organization_id = $2 for no key update`,
      [scope.triggerRunId, scope.organizationId],
    );
    return result.rows[0];
  }

  async recordProgressCredentialCooldown(
    input: RecordProgressCredentialCooldownInput,
  ): Promise<void> {
    await this.runtime.transaction(async (transaction) => {
      const open = await transaction.query(OPEN_PROGRESS_RUN, [
        input.triggerRunId,
        input.organizationId,
      ]);
      if (open.rowCount === 0) return;
      // Both paths lock the message first so waiting on one message does not stall its credential.
      if ((await this.lockProgressRow(transaction, input)) === undefined) return;
      await this.locks.withTxLock(transaction, `progress-credential:${input.key}`);
      await transaction.query(
        `update run_progress_messages set credential_retry_at = greatest(
           case when credential_key = $3 then credential_retry_at end, $4::timestamptz),
         credential_rejected_until = greatest(
           case when credential_key = $3 then credential_rejected_until end, $5::timestamptz),
         credential_key = $3 where organization_id = $1 and trigger_run_id = $2`,
        [input.organizationId, input.triggerRunId, input.key, input.retryAt, input.rejectedUntil],
      );
    });
  }

  async listOpenRunProgressMessages(
    afterRunId: string | null,
    limit: number,
  ): Promise<RunProgressMessage[]> {
    return (
      await this.runtime.query<Row<RunProgressMessage>>(
        `select ${MESSAGE} from run_progress_messages
         where ($1::uuid is null or trigger_run_id > $1) and (state in ('pending', 'active') or settle_at is not null)
           and exists (select 1 from trigger_runs run where run.id = trigger_run_id and run.payload_expiry_state is null)
         order by trigger_run_id limit $2`,
        [afterRunId, limit],
      )
    ).rows;
  }

  async listRunProgressMessagesToFinish(
    now: Date,
    limit: number,
    settleThrough = now,
  ): Promise<RunProgressMessage[]> {
    return (
      await this.runtime.query<Row<RunProgressMessage>>(
        `select ${MESSAGE.split(",")
          .map((part) => `message.${part.trim()}`)
          .join(",")} from run_progress_messages message
      join trigger_runs run on run.id = message.trigger_run_id
      where run.payload_expiry_state is null and ((message.state = 'creating' and (message.lease_owner is null or message.lease_expires_at <= $1))
        or (message.state = 'active' and message.lease_owner is not null and message.lease_expires_at <= $1)
        or (message.state = 'finished' and message.settle_at <= $3 and (message.retry_at is null or message.retry_at <= $3))
        or ((message.retry_at is null or message.retry_at <= $1) and (
          (message.state in ('active','finished') and message.compensation_requested_gen > message.compensation_done_gen and (message.compensation_not_before is null or message.compensation_not_before <= $1))
          or (message.state in ('pending','active') and run.status <> 'running')
          or (message.state = 'pending' and (exists(select 1 from run_timeline_events event where event.trigger_run_id = run.id and event.kind = 'run_started')
            or exists(select 1 from workflow_step_runs step where step.trigger_run_id = run.id and step.started_at is not null))))))
      order by message.updated_at, message.trigger_run_id limit $2`,
        [now, limit, settleThrough],
      )
    ).rows;
  }

  async requestCompensation(
    organizationId: string,
    runId: string,
    notBefore?: Date,
  ): Promise<number | undefined> {
    return (
      await this.runtime.query<{ generation: number }>(
        `with open_run as materialized (${OPEN_PROGRESS_RUN})
        update run_progress_messages set compensation_requested_gen = compensation_requested_gen + 1,
      compensation_not_before = case when $3::timestamptz is null then null
        when compensation_requested_gen > compensation_done_gen and compensation_not_before is null then null
        when compensation_requested_gen > compensation_done_gen then least(compensation_not_before, $3::timestamptz)
        else $3::timestamptz end where trigger_run_id = $1 and organization_id = $2 and exists (select 1 from open_run) returning compensation_requested_gen as generation`,
        [runId, organizationId, notBefore ?? null],
      )
    ).rows[0]?.generation;
  }

  async completeCompensation(
    organizationId: string,
    runId: string,
    observedGen: number,
  ): Promise<void> {
    if (!Number.isInteger(observedGen) || observedGen < 0)
      throw new RangeError("Invalid compensation generation");
    await this.runtime.query(
      `with open_run as materialized (${OPEN_PROGRESS_RUN})
       update run_progress_messages set compensation_done_gen = greatest(compensation_done_gen, least(compensation_requested_gen, $3))
       where trigger_run_id = $1 and organization_id = $2 and exists (select 1 from open_run)`,
      [runId, organizationId, observedGen],
    );
  }
}
