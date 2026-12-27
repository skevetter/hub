import type { Database, TriggerRunRecord } from "../db/types.js";
import { sourceDestination, wantsFailureReport } from "../held-replies/source.js";
import { modelCallSentence } from "../run-timeline/model-call-failure.js";
import type { TriggerProvider } from "../triggers/index.js";

/** Hands the run's source what the agent of the step that failed had said, when it said anything. */
export async function deliverFailedRunReport(
  database: Database,
  provider: TriggerProvider,
  run: Extract<TriggerRunRecord, { outcome: "accepted" }>,
  reason: string,
): Promise<void> {
  if (provider.onFailedRunReport === undefined) return;
  const model = modelCallSentence(reason);
  const report = model === undefined ? await failedStepReport(database, run.id) : undefined;
  if (model === undefined && report === undefined) return;
  await provider.onFailedRunReport(run.triggerContext, {
    triggerRunId: run.id,
    reason,
    ...(report === undefined ? {} : { report }),
  });
}

/** Records the comment a held run's source would have been given about its failure. */
export async function recordHeldFailureReport(
  database: Database,
  run: Extract<TriggerRunRecord, { outcome: "accepted" }>,
): Promise<void> {
  if (!wantsFailureReport(run.triggerContext)) return;
  const body = modelCallSentence(run.failureReason) ?? (await failedStepReport(database, run.id));
  if (body === undefined) return;
  await database.heldReplies.record({
    organizationId: run.organizationId,
    runId: run.id,
    kind: "failure_report",
    dedupeKey: "failure_report",
    destination: sourceDestination(run.triggerContext),
    body,
  });
}

async function failedStepReport(database: Database, runId: string): Promise<string | undefined> {
  const steps = await database.listWorkflowStepRunsForTriggerRun(runId);
  const failed = steps.findLast((step) => step.status === "failed" || step.status === "timed_out");
  const output = failed?.output;
  if (typeof output !== "object" || output === null || Array.isArray(output)) return undefined;
  const report: unknown = Reflect.get(output, "report");
  return typeof report === "string" ? report : undefined;
}
