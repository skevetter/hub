import { repeatRanges, type RepeatRange } from "../config/repeat.js";
import type { CompiledRetry } from "../config/retry.js";
import { parseCompiledHubConfig } from "../config/compiler.js";
import { triggerDocumentName } from "../configuration/store.js";
import type { Database, ProjectActivityRunRecord, TriggerRunRecord } from "../db/types.js";
import type { ActivityRunDetail } from "../projects/activity-run-view.js";
import { explainRun } from "./run-explanations.js";

/** The `retry` of one step, by the step's place in the trigger. */
export type StepRetry = CompiledRetry & { ordinal: number };

/**
 * What the run page says about a run: each failure in plain words, and for steps which ran more
 * than once, which ranges it repeats and which steps retry.
 */
export async function describePasses(
  database: Database,
  activity: ProjectActivityRunRecord,
  detail: ActivityRunDetail,
  { forMember }: { forMember: boolean },
): Promise<{ repeats?: RepeatRange[]; retries?: StepRetry[] }> {
  const rows = [...(detail.earlierSteps ?? []), ...detail.steps];
  const failed = detail.run.failureReason !== null || rows.some((row) => row.failureReason);
  if (!failed && detail.earlierSteps === undefined) return {};
  const trigger = await runTrigger(database, activity.run);
  explainRun(detail, { trigger, forMember });
  if (detail.earlierSteps === undefined || trigger === undefined) return {};
  const { steps } = trigger;
  const retries = steps.flatMap((step, ordinal) =>
    "retry" in step && step.retry !== undefined ? [{ ...step.retry, ordinal }] : [],
  );
  return { repeats: repeatRanges(steps), ...(retries.length === 0 ? {} : { retries }) };
}

/**
 * The trigger as it was when the run started. A revision this build can no longer read costs the
 * run page its limits and pass numbers, never the page.
 */
async function runTrigger(database: Database, run: TriggerRunRecord) {
  const revision = await database.findProjectConfigurationRevision(
    run.projectId,
    run.configurationRevisionId,
  );
  if (revision === undefined) return undefined;
  const name = triggerDocumentName(revision) ?? run.configuredTriggerName;
  try {
    return parseCompiledHubConfig(revision.normalizedConfiguration).triggers.find(
      (candidate) => candidate.name === name,
    );
  } catch {
    return undefined;
  }
}
