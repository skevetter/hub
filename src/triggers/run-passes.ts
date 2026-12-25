import { repeatRanges, type RepeatRange } from "../config/repeat.js";
import type { CompiledRetry } from "../config/retry.js";
import { parseCompiledHubConfig } from "../config/compiler.js";
import { triggerDocumentName } from "../configuration/store.js";
import type { Database, ProjectActivityRunRecord, TriggerRunRecord } from "../db/types.js";
import type { ActivityRunDetail } from "../projects/activity-run-view.js";
import { REPEAT_EXHAUSTED_REASON } from "../workflows/repeat.js";

/** The `retry` of one step, by the step's place in the trigger. */
export type StepRetry = CompiledRetry & { ordinal: number };

/**
 * What the run page says about a run whose steps ran more than once: which ranges it repeats,
 * which steps retry, and, in place of the stored code, how many passes it took to give up.
 */
export async function describePasses(
  database: Database,
  activity: ProjectActivityRunRecord,
  detail: ActivityRunDetail,
): Promise<{ repeats?: RepeatRange[]; retries?: StepRetry[] }> {
  const { run } = activity;
  if (run.outcome === "accepted" && run.failureReason === REPEAT_EXHAUSTED_REASON) {
    const passes = Math.max(...activity.steps.map((step) => step.iteration));
    detail.run.failureReason = `Still failing after ${passes} passes`;
  }
  if (detail.earlierSteps === undefined) return {};
  const steps = await triggerSteps(database, activity.run);
  if (steps === undefined) return {};
  const retries = steps.flatMap((step, ordinal) =>
    "retry" in step && step.retry !== undefined ? [{ ...step.retry, ordinal }] : [],
  );
  return { repeats: repeatRanges(steps), ...(retries.length === 0 ? {} : { retries }) };
}

/** The steps of the trigger as it was when the run started. */
async function triggerSteps(database: Database, run: TriggerRunRecord) {
  const revision = await database.findProjectConfigurationRevision(
    run.projectId,
    run.configurationRevisionId,
  );
  if (revision === undefined) return undefined;
  const name = triggerDocumentName(revision) ?? run.configuredTriggerName;
  const trigger = parseCompiledHubConfig(revision.normalizedConfiguration).triggers.find(
    (candidate) => candidate.name === name,
  );
  return trigger?.steps;
}
