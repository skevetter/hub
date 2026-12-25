import type { Database, TriggerRunRecord } from "../db/types.js";
import type { TriggerProvider } from "../triggers/index.js";

/** Hands the run's source what the agent of the step that failed had said, when it said anything. */
export async function deliverFailedRunReport(
  database: Database,
  provider: TriggerProvider,
  run: Extract<TriggerRunRecord, { outcome: "accepted" }>,
  reason: string,
): Promise<void> {
  if (provider.onFailedRunReport === undefined) return;
  const steps = await database.listWorkflowStepRunsForTriggerRun(run.id);
  const failed = steps.findLast((step) => step.status === "failed" || step.status === "timed_out");
  const output = failed?.output;
  if (typeof output !== "object" || output === null || Array.isArray(output)) return;
  const report: unknown = Reflect.get(output, "report");
  if (typeof report !== "string") return;
  await provider.onFailedRunReport(run.triggerContext, { triggerRunId: run.id, reason, report });
}
