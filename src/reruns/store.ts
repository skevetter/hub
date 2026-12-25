import type { DatabaseRuntime, QueryRow } from "../db/runtime/index.js";
import type { DurableProviderEvent } from "../db/types.js";
import { rerunDeliveryPrefix } from "./delivery.js";

/** The receipt a re-run is admitted on: a copy of the original event, routed to one revision. */
export interface PersistRerunReceiptInput {
  organizationId: string;
  originalReceiptId: string;
  deliveryId: string;
  projectId: string;
  configurationRevisionId: string;
  startedByUserId?: string;
}

export interface RunRerunLink {
  runId: string;
  createdAt: Date;
}

export interface RerunStore {
  /**
   * Copies a receipt's event under the given delivery id, or returns the copy already made under
   * it. Undefined when the original's payload is gone.
   */
  persistReceipt(input: PersistRerunReceiptInput): Promise<DurableProviderEvent | undefined>;
  /** The runs started by running this one again, newest first. */
  list(organizationId: string, runId: string): Promise<RunRerunLink[]>;
}

interface EventRow extends QueryRow {
  id: string;
  delivery_id: string;
  source: string;
  payload: unknown;
  received_at: Date;
  project_id: string;
  configuration_revision_id: string;
  connection_id: string | null;
  resource_id: string | null;
}

interface LinkRow extends QueryRow {
  id: string;
  created_at: Date;
}

export class RerunRepository implements RerunStore {
  constructor(private readonly runtime: DatabaseRuntime) {}

  async persistReceipt(input: PersistRerunReceiptInput): Promise<DurableProviderEvent | undefined> {
    await this.runtime.query(
      `insert into provider_event_receipts
         (organization_id, provider, connection_id, resource_id, delivery_id,
          provider_application_id, provider_configuration_version, source, repo, payload,
          started_by_user_id, accepted_routes, manual_replay_binding)
       select organization_id, provider, connection_id, resource_id, $3,
          provider_application_id, provider_configuration_version, source, repo, payload, $4,
          jsonb_build_array(
            route || jsonb_build_object('configurationRevisionId', $6::text)),
          manual_replay_binding
         from provider_event_receipts, jsonb_array_elements(accepted_routes) as route
        where organization_id = $1 and id = $2 and payload_expiry_state is null
          and route->>'projectId' = $5
       on conflict do nothing`,
      [
        input.organizationId,
        input.originalReceiptId,
        input.deliveryId,
        input.startedByUserId ?? null,
        input.projectId,
        input.configurationRevisionId,
      ],
    );
    const { rows } = await this.runtime.query<EventRow>(
      `select id, delivery_id, source, payload, received_at,
          accepted_routes->0->>'projectId' as project_id,
          accepted_routes->0->>'configurationRevisionId' as configuration_revision_id,
          accepted_routes->0->>'connectionId' as connection_id,
          accepted_routes->0->>'resourceId' as resource_id
         from provider_event_receipts
        where organization_id = $1 and delivery_id = $2 and payload_expiry_state is null`,
      [input.organizationId, input.deliveryId],
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    return {
      providerEventReceiptId: row.id,
      organizationId: input.organizationId,
      projectId: row.project_id,
      configurationRevisionId: row.configuration_revision_id,
      deliveryId: row.delivery_id,
      source: row.source,
      payload: row.payload,
      receivedAt: row.received_at,
      connectionId: row.connection_id,
      resourceId: row.resource_id,
    };
  }

  async list(organizationId: string, runId: string): Promise<RunRerunLink[]> {
    // A re-run is always received after its original, which bounds the receipts to look through.
    const { rows } = await this.runtime.query<LinkRow>(
      `select runs.id, runs.created_at
         from trigger_runs original
         join provider_event_receipts receipts
           on receipts.organization_id = original.organization_id
          and receipts.received_at >= original.created_at - interval '1 hour'
          and starts_with(receipts.delivery_id, $3)
         join trigger_runs runs
           on runs.provider_event_receipt_id = receipts.id
          and runs.organization_id = receipts.organization_id
        where original.organization_id = $1 and original.id = $2
        order by runs.created_at desc, runs.id desc`,
      [organizationId, runId, rerunDeliveryPrefix(runId)],
    );
    return rows.map((row) => ({ runId: row.id, createdAt: row.created_at }));
  }
}
