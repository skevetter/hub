import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { reportFailure } from "../../../failures/index.js";
import { logger } from "../../../logger.js";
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
 * The URL must reach PostgreSQL directly or through a session pooler: with transaction pooling the
 * timeout and the lock would not stay on the connection that runs the migration.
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
  // pg reads query_timeout from the URL, and it would cancel a long migration on the client side.
  url.searchParams.delete("query_timeout");
  const client = new Client({
    connectionString: url.toString(),
    connectionTimeoutMillis: DEFAULT_ACQUIRE_TIMEOUT_MS,
  });
  client.on("error", report);
  try {
    await client.connect();
    // The server or role may set its own limit, so ask for none instead of leaving it unset.
    await client.query("set statement_timeout = 0");
    logger.info({ stage: "database.migrate", event: "lock_wait" }, "Waiting for migration lock");
    await client.query("select pg_advisory_lock(hashtextextended($1, 0))", [MIGRATION_LOCK_KEY]);
    logger.info({ stage: "database.migrate", event: "lock_held" }, "Running migrations");
    await migrate(drizzle(client, { schema }), { migrationsFolder });
  } catch (error) {
    report(error);
    throw error;
  } finally {
    // Ending the session also releases its advisory lock.
    await client.end().catch(report);
  }
}
