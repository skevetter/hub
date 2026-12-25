import type { DatabaseRuntime, QueryRow } from "../db/runtime/index.js";
import { testOf } from "../reruns/delivery.js";

export interface HeldReply {
  kind: "reply" | "reaction" | "failure_report" | "progress";
  destination: string;
  body: string;
  createdAt: Date;
}

export interface RecordHeldReplyInput extends Omit<HeldReply, "createdAt"> {
  organizationId: string;
  runId: string;
  dedupeKey: string;
}

export interface HeldReplyStore {
  /** Whether Hub keeps what it would send to this run's source. */
  holds(organizationId: string, runId: string): Promise<boolean>;
  record(input: RecordHeldReplyInput): Promise<void>;
  list(organizationId: string, runId: string): Promise<HeldReply[]>;
}

interface HeldReplyRow extends QueryRow {
  kind: HeldReply["kind"];
  destination: string;
  body: string;
  created_at: Date;
}

export class HeldReplyRepository implements HeldReplyStore {
  constructor(private readonly runtime: DatabaseRuntime) {}

  async holds(organizationId: string, runId: string): Promise<boolean> {
    const { rows } = await this.runtime.query<QueryRow & { delivery_id: string }>(
      `select receipts.delivery_id
         from trigger_runs runs
         join provider_event_receipts receipts
           on receipts.id = runs.provider_event_receipt_id
          and receipts.organization_id = runs.organization_id
        where runs.organization_id = $1 and runs.id = $2`,
      [organizationId, runId],
    );
    return rows[0] !== undefined && testOf(rows[0].delivery_id)?.held === true;
  }

  async record(input: RecordHeldReplyInput): Promise<void> {
    // A run whose content has expired keeps none of it, however late the send would have been.
    await this.runtime.query(
      `insert into held_replies
         (organization_id, trigger_run_id, kind, dedupe_key, destination, body)
       select organization_id, id, $3, $4, $5, $6
         from trigger_runs
        where organization_id = $1 and id = $2 and payload_expiry_state is null
       on conflict do nothing`,
      [
        input.organizationId,
        input.runId,
        input.kind,
        input.dedupeKey,
        input.destination,
        input.body,
      ],
    );
  }

  async list(organizationId: string, runId: string): Promise<HeldReply[]> {
    const { rows } = await this.runtime.query<HeldReplyRow>(
      `select kind, destination, body, created_at from held_replies
        where organization_id = $1 and trigger_run_id = $2
        order by created_at, id`,
      [organizationId, runId],
    );
    return rows.map(({ kind, destination, body, created_at }) => ({
      kind,
      destination,
      body,
      createdAt: created_at,
    }));
  }
}
