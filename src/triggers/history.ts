import { parseDocument } from "yaml";

import type { Database, OrganizationTriggerRecord } from "../db/types.js";
import { withEnabled } from "./enabled.js";
import { lineDiff } from "./line-diff.js";
import type { TriggerRevisionSummary } from "./revision-store.js";
import type { OrganizationTriggerStore } from "./store.js";

const HISTORY_PAGE_SIZE = 10;
/** How far back a document is looked for again. */
const SAME_AS_REACH = 200;

export interface TriggerHistoryVersion {
  version: number;
  createdAt: string;
  savedBy: string;
  current: boolean;
  /** Says which earlier version this one brought back, as a restore does. */
  sameAs: string | null;
  /** What changed from the version before. The first version shows its whole document. */
  changes: string;
  /** What restoring it would change in the current document. Empty when nothing would. */
  restore: string;
}

export interface TriggerHistoryPage {
  /** The revision the reader saw as current, which a restore must still find in place. */
  activeRevisionId: string;
  versions: TriggerHistoryVersion[];
  olderBefore: number | null;
}

/** Raised when the trigger was saved after the reader last saw it. */
export class TriggerChangedError extends Error {
  readonly code = "conflict";

  constructor() {
    super("The trigger was saved since this history was read. Reload it and try again.");
    this.name = "TriggerChangedError";
  }
}

/** A restore brings back the document, never whether the trigger is on. */
function restoredYaml(yaml: string, enabled: boolean): string {
  return isEnabled(yaml) === enabled ? yaml : withEnabled(yaml, enabled);
}

function isEnabled(yaml: string): boolean {
  return parseDocument(yaml, { compat: ["timestamp"] }).get("enabled") !== false;
}

function savedBy(revision: TriggerRevisionSummary): string {
  if (revision.authorName !== null) return revision.authorName;
  if (revision.sourceKind === "github") return "GitHub sync";
  if (revision.sourceKind === "project_migration") return "a migration";
  if (revision.evidenceKind === "api-key") return "an API key";
  if (revision.evidenceKind === "cli-credential") return "a CLI login";
  return "a former member";
}

/**
 * Compares documents and stores nothing, so it holds for any version. Turning a trigger on or
 * off is not bringing an earlier one back, so a save that changed only that says nothing.
 */
function sameAs(rows: readonly TriggerRevisionSummary[], index: number): string | null {
  const [revision, previous, ...older] = rows.slice(index);
  if (revision === undefined || previous === undefined) return null;
  const document = withEnabled(revision.yaml, true);
  if (withEnabled(previous.yaml, true) === document) return null;
  const original = older.findLast(({ yaml }) => withEnabled(yaml, true) === document);
  if (original === undefined) return null;
  const switched = isEnabled(original.yaml) !== isEnabled(revision.yaml);
  return `Same as version ${original.version}${switched ? " apart from on or off" : ""}.`;
}

export async function readTriggerHistory(
  database: Database,
  store: OrganizationTriggerStore,
  trigger: OrganizationTriggerRecord,
  before?: number,
): Promise<TriggerHistoryPage> {
  // Reaches past the page: for the oldest row's comparison, and for what a row brought back.
  const rows = await database.triggerRevisions.list(trigger.organizationId, trigger.id, {
    ...(before === undefined ? {} : { before }),
    limit: SAME_AS_REACH,
  });
  const active = await store.activeRevision(trigger);
  const versions = rows.slice(0, HISTORY_PAGE_SIZE).map((revision, index) => ({
    version: revision.version,
    createdAt: revision.createdAt.toISOString(),
    savedBy: savedBy(revision),
    current: revision.version === active.version,
    sameAs: sameAs(rows, index),
    changes: lineDiff(rows[index + 1]?.yaml ?? "", revision.yaml),
    restore: lineDiff(active.yaml, restoredYaml(revision.yaml, trigger.enabled)),
  }));
  return {
    activeRevisionId: active.id,
    versions,
    olderBefore: rows.length > HISTORY_PAGE_SIZE ? (versions.at(-1)?.version ?? null) : null,
  };
}

/** The saved documents themselves, for the public API. */
export async function listTriggerRevisions(
  database: Database,
  store: OrganizationTriggerStore,
  trigger: OrganizationTriggerRecord,
  page: { before?: number | undefined; limit: number },
) {
  const rows = await database.triggerRevisions.list(trigger.organizationId, trigger.id, {
    ...(page.before === undefined ? {} : { before: page.before }),
    limit: page.limit + 1,
  });
  const active = await store.activeRevision(trigger);
  const revisions = rows.slice(0, page.limit).map((revision) => ({
    version: revision.version,
    createdAt: revision.createdAt.toISOString(),
    savedBy: savedBy(revision),
    current: revision.version === active.version,
    yaml: revision.yaml,
  }));
  return {
    revisions,
    nextBefore: rows.length > page.limit ? (revisions.at(-1)?.version ?? null) : null,
  };
}

/** Saves an earlier document as a new version, through every check an ordinary save makes. */
export async function restoreTriggerRevision(
  database: Database,
  store: OrganizationTriggerStore,
  trigger: OrganizationTriggerRecord,
  input: { version: number; activeRevisionId: string; userId: string },
) {
  if (trigger.activeRevisionId !== input.activeRevisionId) throw new TriggerChangedError();
  const revision = await database.triggerRevisions.find(
    trigger.organizationId,
    trigger.id,
    input.version,
  );
  if (revision === undefined) throw new Error("trigger revision not found");
  return store.save({
    triggerId: trigger.id,
    yaml: restoredYaml(revision.yaml, trigger.enabled),
    userId: input.userId,
  });
}
