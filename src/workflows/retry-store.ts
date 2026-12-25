import { z } from "zod";
import { CompiledRetrySchema } from "../config/retry.js";
import type { QueryHandle, QueryRow } from "../db/runtime/index.js";
import { isRetryable, type RetriedStepKind } from "./retry-reasons.js";

/** The rows this reads, as the run and step tables name them. */
export interface FailedAttempt {
  run: {
    id: string;
    configuration_revision_id: string;
    configured_trigger_name: string;
    payload_expiry_state: unknown;
  };
  step: { id: string; ordinal: number; attempt: number };
  reason: string;
  at: Date;
}

interface RevisionRow extends QueryRow {
  normalized_configuration: unknown;
}

/** Only what this reads: failing a run must not depend on the rest of the revision. */
const RetryConfigurationSchema = z.object({
  triggers: z.array(
    z.object({
      name: z.string(),
      // `retry` is absent on most steps, and a bare `z.unknown()` key is required.
      steps: z.array(z.object({ kind: z.string().optional(), retry: z.unknown().optional() })),
    }),
  ),
});

/**
 * Adds the next attempt when a step which is about to fail its run has one left. The caller holds
 * the run's row lock, has finished the failed row, and leaves the run running when this is true.
 * The failed row is never changed again.
 */
export async function retryFailedStep(
  client: QueryHandle,
  { run, step, reason, at }: FailedAttempt,
): Promise<boolean> {
  if (run.payload_expiry_state != null) return false;
  const compiled = await configuredStep(client, run, step.ordinal);
  const retry = CompiledRetrySchema.safeParse(compiled?.retry);
  if (!retry.success || step.attempt > retry.data.max) return false;
  if (!isRetryable(stepKind(compiled?.kind), retry.data.on, reason)) return false;
  const added = await client.query(
    `insert into workflow_step_runs (trigger_run_id, step_id, ordinal, iteration, attempt, status)
     select trigger_run_id, step_id, ordinal, iteration, attempt + 1, 'pending'
       from workflow_step_runs where id = $1
     on conflict (trigger_run_id, ordinal, iteration, attempt) do nothing
     returning id`,
    [step.id],
  );
  if (added.rows.length === 0) return false;
  await client.query(
    `insert into workflow_wakeups (trigger_run_id, available_at, lease_expires_at)
     values ($1, $2, null)
     on conflict (trigger_run_id) do update
     set available_at = excluded.available_at, lease_expires_at = null, waiting_for_daemon_id = null`,
    [run.id, at],
  );
  return true;
}

function stepKind(kind: string | undefined): RetriedStepKind {
  return kind === "script" || kind === "request" ? kind : "agent";
}

async function configuredStep(client: QueryHandle, run: FailedAttempt["run"], ordinal: number) {
  const { rows } = await client.query<RevisionRow>(
    "select normalized_configuration from project_configuration_revisions where id = $1",
    [run.configuration_revision_id],
  );
  const configuration = RetryConfigurationSchema.safeParse(rows[0]?.normalized_configuration);
  if (!configuration.success) return undefined;
  return configuration.data.triggers.find(({ name }) => name === run.configured_trigger_name)
    ?.steps[ordinal];
}
