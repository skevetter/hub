import { createHash } from "node:crypto";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { seedProject } from "../db/test-utils/seed-run.js";
import type { Database } from "../db/types.js";

/** A stable execution id for a readable name: execution ids are UUIDs in the database. */
export function executionUuid(name: string): string {
  const hex = createHash("sha256").update(name).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** A database with an execution row for each name, which credentials are stored against. */
export async function executionDatabase(names: readonly string[]): Promise<Database> {
  const organizationId = "authority";
  const database = await createTestDatabase({ organizationIds: [organizationId] });
  const { projectId, configurationRevisionId } = await seedProject(database, organizationId);
  for (const name of names)
    await database.insertAgentExecution({
      id: executionUuid(name),
      organizationId,
      projectId,
      machineId: null,
      triggerContext: {},
      outputContext: {},
      configurationRevisionId,
    });
  return database;
}
