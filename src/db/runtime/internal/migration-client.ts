import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { reportFailure } from "../../../failures/index.js";
import * as schema from "../../schema.js";
import { DEFAULT_ACQUIRE_TIMEOUT_MS } from "./pool.js";

export const MIGRATION_LOCK_KEY = "database:migrations";

export interface PostgresMigrationOptions {
  connectionString: string;
  migrationsFolder: string;
}

/**
 * Runs migrations on one connection of their own. The shared pool cancels any statement that runs
 * over 3 seconds, which is right for requests but would abort an index build or a backfill on a
 * large table. The advisory lock makes machines that start together migrate one at a time.
 */
export async function runPostgresMigrations(options: PostgresMigrationOptions): Promise<void> {
  const { connectionString, migrationsFolder } = options;
  const url = new URL(connectionString);
  const scrubValues = [connectionString, url.password, decodeURIComponent(url.password)];
  const report = (error: unknown) =>
    reportFailure(
      error,
      { operation: "database.postgres.migrate", component: "database" },
      { scrubValues },
    );
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: DEFAULT_ACQUIRE_TIMEOUT_MS,
  });
  client.on("error", report);
  try {
    await client.connect();
    // The server or role may set its own limit, so ask for none instead of leaving it unset.
    await client.query("set statement_timeout = 0");
    await client.query("select pg_advisory_lock(hashtextextended($1, 0))", [MIGRATION_LOCK_KEY]);
    await migrate(drizzle(client, { schema }), { migrationsFolder });
  } catch (error) {
    report(error);
    throw error;
  } finally {
    // Ending the session also releases its advisory lock.
    await client.end().catch(report);
  }
}
