import { parseCompiledHubConfig } from "../config/compiler.js";
import type { Database } from "../db/types.js";

/**
 * Where a trigger's runs from before it was migrated live: the old project, under the old name.
 * Both are undefined for a trigger which was never part of a project configuration.
 */
export async function legacyRunScope(
  database: Pick<Database, "findOrganizationTriggerMigrationRevision">,
  triggerId: string,
) {
  const revision = await database.findOrganizationTriggerMigrationRevision(triggerId);
  const evidence: unknown = revision?.sourceEvidence;
  const legacyProjectId =
    typeof evidence === "object" &&
    evidence !== null &&
    "legacyProjectId" in evidence &&
    typeof evidence.legacyProjectId === "string"
      ? evidence.legacyProjectId
      : undefined;
  const legacyTriggerName =
    revision === undefined
      ? undefined
      : parseCompiledHubConfig(revision.normalizedConfiguration).triggers[0]?.name;
  return { legacyProjectId, legacyTriggerName };
}
