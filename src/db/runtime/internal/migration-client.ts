import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { reportFailure } from "../../../failures/index.js";
import { logger } from "../../../logger.js";
import * as schema from "../../feature-schemas.js";
import {
  APPLIED_MIGRATIONS_QUERY,
  assertNoSkippedMigrations,
  type AppliedMigration,
} from "./migration-guard.js";
import { DEFAULT_ACQUIRE_TIMEOUT_MS } from "./pool.js";

export const MIGRATION_LOCK_KEY = "database:migrations";
export const DEFAULT_MIGRATION_LOCK_WAIT_MS = 300_000;
const DEFAULT_STATEMENT_LOCK_WAIT_MS = 30_000;
const LOCK_NOT_AVAILABLE = "55P03";

export interface PostgresMigrationOptions {
  connectionString: string;
  migrationsFolder: string;
  /** How long to wait for another machine's migration to finish before giving up. */
  lockWaitMs?: number | undefined;
  /** How long a migration statement waits for a table lock once the migration lock is held. */
  statementLockWaitMs?: number | undefined;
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
  const lockWaitMs = options.lockWaitMs ?? DEFAULT_MIGRATION_LOCK_WAIT_MS;
  const statementLockWaitMs = options.statementLockWaitMs ?? DEFAULT_STATEMENT_LOCK_WAIT_MS;
  const url = new URL(connectionString);
  const scrubValues = [connectionString, url.password, decodeURIComponent(url.password)];
  const report = (error: unknown) =>
    reportFailure(
      error,
      { operation: "database.postgres.migrate", component: "database" },
      { scrubValues },
    );
  const client = new Client({
    connectionString: withoutQueryTimeout(connectionString),
    connectionTimeoutMillis: DEFAULT_ACQUIRE_TIMEOUT_MS,
  });
  client.on("error", report);
  try {
    await client.connect();
    // The server or role may set its own limit, so ask for none instead of leaving it unset.
    await client.query("set statement_timeout = 0");
    const waitedMs = await acquireMigrationLock(client, lockWaitMs);
    logger.info({ stage: "database.migrate", event: "lock_held", waitedMs }, "Running migrations");
    // Without a limit, an ALTER TABLE queued behind an idle transaction would block every query
    // on that table. Index builds and backfills are not lock waits and still run as long as needed.
    await setLockTimeout(client, statementLockWaitMs);
    await migrate(drizzle(client, { schema }), { migrationsFolder });
    const applied = await client.query<AppliedMigration>(APPLIED_MIGRATIONS_QUERY);
    assertNoSkippedMigrations(readMigrationFiles({ migrationsFolder }), applied.rows);
  } catch (error) {
    report(error);
    throw error;
  } finally {
    // Ending the session also releases its advisory lock.
    await client.end().catch(report);
  }
}

/**
 * pg reads query_timeout from the URL, and it would cancel a long migration on the client side.
 * Only that pair is removed, so credentials and other options reach pg exactly as written.
 */
export function withoutQueryTimeout(connectionString: string): string {
  const queryStart = connectionString.indexOf("?");
  if (queryStart === -1) return connectionString;
  const base = connectionString.slice(0, queryStart);
  const kept = connectionString
    .slice(queryStart + 1)
    .split("&")
    .filter((pair) => !new URLSearchParams(pair).has("query_timeout"));
  return kept.length === 0 ? base : `${base}?${kept.join("&")}`;
}

async function setLockTimeout(client: Client, ms: number): Promise<void> {
  await client.query("select set_config('lock_timeout', $1, false)", [`${ms}ms`]);
}

async function acquireMigrationLock(client: Client, waitMs: number): Promise<number> {
  const started = performance.now();
  await setLockTimeout(client, waitMs);
  logger.info({ stage: "database.migrate", event: "lock_wait" }, "Waiting for migration lock");
  try {
    await client.query("select pg_advisory_lock(hashtextextended($1, 0))", [MIGRATION_LOCK_KEY]);
  } catch (error) {
    if (!isLockNotAvailable(error)) throw error;
    throw new Error(
      `Timed out after ${waitMs} ms waiting for the migration lock, held by ${await lockHolder(client)}`,
      { cause: error },
    );
  }
  return Math.round(performance.now() - started);
}

function isLockNotAvailable(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === LOCK_NOT_AVAILABLE
  );
}

async function lockHolder(client: Client): Promise<string> {
  try {
    // Advisory lock keys are stored in pg_locks as the high and low halves of the bigint.
    const holders = await client.query<{
      pid: number;
      state: string | null;
      query_start: Date | null;
    }>(
      `select locks.pid, activity.state, activity.query_start
       from pg_locks locks left join pg_stat_activity activity on activity.pid = locks.pid
       where locks.locktype = 'advisory' and locks.granted and locks.objsubid = 1
         and locks.database = (select oid from pg_database where datname = current_database())
         and ((locks.classid::bigint << 32) | locks.objid::bigint) = hashtextextended($1, 0)
       limit 1`,
      [MIGRATION_LOCK_KEY],
    );
    const holder = holders.rows[0];
    if (holder === undefined) return "an unknown session";
    const since = holder.query_start === null ? "unknown" : holder.query_start.toISOString();
    return `backend pid ${holder.pid} (state ${holder.state ?? "unknown"}, query started ${since})`;
  } catch {
    return "an unknown session";
  }
}
