import { repeatRanges, type RepeatRange } from "../config/repeat.js";
import { parseCompiledHubConfig } from "../config/compiler.js";
import { triggerDocumentName } from "../configuration/store.js";
import type { Database, ProjectActivityRunRecord, TriggerRunRecord } from "../db/types.js";
import type { ActivityRunDetail } from "../projects/activity-run-view.js";
import { REPEAT_EXHAUSTED_REASON } from "../workflows/repeat.js";

/**
 * What the run page says about a repeated run: which ranges it repeats, and, in place of the
 * stored code, how many passes it took to give up.
 */
export async function describePasses(
  database: Database,
  activity: ProjectActivityRunRecord,
  detail: ActivityRunDetail,
): Promise<{ repeats?: RepeatRange[] }> {
  const { run } = activity;
  if (run.outcome === "accepted" && run.failureReason === REPEAT_EXHAUSTED_REASON) {
    const passes = Math.max(...activity.steps.map((step) => step.iteration));
    detail.run.failureReason = `Still failing after ${passes} passes`;
  }
  if (detail.earlierSteps === undefined) return {};
  const repeats = await runRanges(database, activity.run);
  return repeats === undefined ? {} : { repeats };
}

/** The ranges of the trigger as it was when the run started. */
async function runRanges(database: Database, run: TriggerRunRecord) {
  const revision = await database.findProjectConfigurationRevision(
    run.projectId,
    run.configurationRevisionId,
  );
  if (revision === undefined) return undefined;
  const name = triggerDocumentName(revision) ?? run.configuredTriggerName;
  const trigger = parseCompiledHubConfig(revision.normalizedConfiguration).triggers.find(
    (candidate) => candidate.name === name,
  );
  return trigger === undefined ? undefined : repeatRanges(trigger.steps);
}
