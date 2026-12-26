import { randomUUID } from "node:crypto";
import type { DatabaseRuntime, QueryRow } from "../db/runtime/index.js";
import type { DurableProviderEvent } from "../db/types.js";
import { notATestDelivery } from "../reruns/delivery.js";

/** Where a trigger's events arrive, whether or not the trigger is on. */
export interface TestEventScope {
  organizationId: string;
  projectId: string;
  routes: readonly { provider: string; connectionId: string; resourceId: string | null }[];
  /** Receipt sources the trigger's events arrive as; absent to read every source. */
  sources?: readonly string[] | undefined;
}

export interface PersistTestReceiptInput {
  organizationId: string;
  projectId: string;
  configurationRevisionId: string;
  deliveryId: string;
  /** Omitted for a schedule tick, which has no earlier event to copy. */
  sourceReceiptId?: string;
  tick?: { payload: unknown };
  startedByUserId?: string;
}

export interface TestRunStore {
  /** Stored events this trigger could have received, newest first, older than `before`. */
  listEvents(
    scope: TestEventScope,
    limit: number,
    before?: string,
  ): Promise<DurableProviderEvent[]>;
  findEvent(scope: TestEventScope, receiptId: string): Promise<DurableProviderEvent | undefined>;
  /**
   * Stores the event under the test's delivery id, or returns the one already stored under it.
   * Undefined when the source event's payload is gone.
   */
  persistReceipt(input: PersistTestReceiptInput): Promise<DurableProviderEvent | undefined>;
}

interface EventRow extends QueryRow {
  id: string;
  delivery_id: string;
  source: string;
  payload: unknown;
  received_at: Date;
  connection_id: string | null;
  resource_id: string | null;
  project_id: string | null;
  configuration_revision_id: string | null;
}

const COLUMNS = `receipts.id, receipts.delivery_id, receipts.source, receipts.payload,
  receipts.received_at, receipts.connection_id, receipts.resource_id,
  receipts.accepted_routes->0->>'projectId' as project_id,
  receipts.accepted_routes->0->>'configurationRevisionId' as configuration_revision_id`;

/**
 * An event belongs to a trigger when it was routed to the trigger's project, or came in on a
 * connection the trigger listens to, which is how a trigger that is off finds its events. Copies
 * Hub made for re-runs and tests are not events.
 */
const BELONGS = `receipts.organization_id = $1 and receipts.payload_expiry_state is null
  and receipts.payload is not null and ${notATestDelivery("receipts.delivery_id")}
  and receipts.delivery_id not like 'rerun:%'
  and (
    receipts.accepted_routes @> jsonb_build_array(jsonb_build_object('projectId', $2::text))
    or exists (
      select 1 from jsonb_to_recordset($3::jsonb)
        as route(provider text, "connectionId" uuid, "resourceId" text)
       where route.provider = receipts.provider
         and route."connectionId" = receipts.connection_id
         and (route."resourceId" is null or route."resourceId" = receipts.resource_id)
    )
  )`;

export class TestRunRepository implements TestRunStore {
  constructor(private readonly runtime: DatabaseRuntime) {}

  async listEvents(
    scope: TestEventScope,
    limit: number,
    before?: string,
  ): Promise<DurableProviderEvent[]> {
    const { rows } = await this.runtime.query<EventRow>(
      `select ${COLUMNS} from provider_event_receipts receipts
        where ${BELONGS} and ($6::text[] is null or receipts.source = any($6))
          and ($5::uuid is null or (receipts.received_at, receipts.id) <
          (select received_at, id from provider_event_receipts where id = $5::uuid))
        order by receipts.received_at desc, receipts.id desc
        limit $4`,
      [...scopeValues(scope), limit, before ?? null, scope.sources ?? null],
    );
    return rows.map((row) => toEvent(scope, row));
  }

  async findEvent(scope: TestEventScope, receiptId: string) {
    const { rows } = await this.runtime.query<EventRow>(
      `select ${COLUMNS} from provider_event_receipts receipts
        where ${BELONGS} and receipts.id = $4`,
      [...scopeValues(scope), receiptId],
    );
    return rows[0] === undefined ? undefined : toEvent(scope, rows[0]);
  }

  async persistReceipt(input: PersistTestReceiptInput): Promise<DurableProviderEvent | undefined> {
    if (input.tick === undefined) await this.copyReceipt(input);
    else await this.insertTick(input, input.tick.payload);
    const { rows } = await this.runtime.query<EventRow>(
      `select ${COLUMNS} from provider_event_receipts receipts
        where receipts.organization_id = $1 and receipts.delivery_id = $2
          and receipts.payload_expiry_state is null`,
      [input.organizationId, input.deliveryId],
    );
    return rows[0] === undefined ? undefined : toEvent(input, rows[0]);
  }

  /** The copy is routed to this trigger alone, at the revision it has now. */
  private async copyReceipt(input: PersistTestReceiptInput): Promise<void> {
    await this.runtime.query(
      `insert into provider_event_receipts
         (organization_id, provider, connection_id, resource_id, delivery_id,
          provider_application_id, provider_configuration_version, source, repo, payload,
          started_by_user_id, accepted_routes, manual_replay_binding)
       select organization_id, provider, connection_id, resource_id, $3,
          provider_application_id, provider_configuration_version, source, repo, payload, $4,
          jsonb_build_array(jsonb_build_object(
            'projectId', $5::text, 'configurationRevisionId', $6::text,
            'connectionId', connection_id, 'resourceId', resource_id)),
          manual_replay_binding
         from provider_event_receipts
        where organization_id = $1 and id = $2 and payload_expiry_state is null
       on conflict do nothing`,
      [
        input.organizationId,
        input.sourceReceiptId,
        input.deliveryId,
        input.startedByUserId ?? null,
        input.projectId,
        input.configurationRevisionId,
      ],
    );
  }

  private async insertTick(input: PersistTestReceiptInput, payload: unknown): Promise<void> {
    await this.runtime.query(
      `insert into provider_event_receipts
         (id, organization_id, provider, delivery_id, source, payload, started_by_user_id,
          accepted_routes)
       values ($1, $2, 'schedule', $3, 'schedule.tick', $4, $5, $6)
       on conflict (organization_id, delivery_id) do nothing`,
      [
        randomUUID(),
        input.organizationId,
        input.deliveryId,
        payload,
        input.startedByUserId ?? null,
        JSON.stringify([
          {
            projectId: input.projectId,
            configurationRevisionId: input.configurationRevisionId,
            connectionId: null,
            resourceId: null,
          },
        ]),
      ],
    );
  }
}

function scopeValues({ organizationId, projectId, routes }: TestEventScope) {
  return [organizationId, projectId, JSON.stringify(routes)];
}

/** A listed event is routed to the trigger asking, whatever it was routed to when it arrived. */
function toEvent(
  { organizationId, projectId }: { organizationId: string; projectId: string },
  row: EventRow,
): DurableProviderEvent {
  return {
    providerEventReceiptId: row.id,
    organizationId,
    projectId,
    configurationRevisionId: row.configuration_revision_id ?? "",
    deliveryId: row.delivery_id,
    source: row.source,
    payload: row.payload,
    receivedAt: row.received_at,
    connectionId: row.connection_id,
    resourceId: row.resource_id,
  };
}
