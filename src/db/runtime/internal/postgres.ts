import { basename } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { reportFailure } from "../../../failures/index.js";
import { logger } from "../../../logger.js";
import type { PoolClient } from "pg";
import { runPostgresMigrations } from "./migration-client.js";
import { createPool, type PostgresPool, type PostgresPoolOptions } from "./pool.js";
import * as schema from "../../feature-schemas.js";
import { DatabaseUnavailableError, toDatabaseError } from "../../errors.js";
import type {
  DatabaseRuntime,
  DatabaseRuntimeBundle,
  DrizzleHandle,
  QueryResult,
  QueryRow,
  TransactionHandle,
} from "../index.js";
import { postgresLocks, type LockConnection } from "../locks/index.js";
import { runtimeFile } from "../../../runtime-files.js";
import { TransactionRollback } from "./transaction-rollback.js";

export { createPool } from "./pool.js";

const MIGRATIONS_FOLDER = runtimeFile("drizzle");
const DEFAULT_POSTGRES_DATABASE = "postgres";

export async function createPostgresRuntime(
  connectionString: string,
  poolOptions: PostgresPoolOptions = {},
): Promise<DatabaseRuntimeBundle> {
  await ensureDatabaseExists(connectionString);
  const pool = createPool(connectionString, poolOptions);
  const runtime = new PostgresRuntime(pool, connectionString, poolOptions.migrationLockWaitMs);
  return {
    runtime,
    locks: postgresLocks((operation) => runtime.withConnection(operation)),
  };
}

/** @package */
export function createPostgresDrizzle(pool: PostgresPool) {
  const database = drizzle(pool, { schema });
  // Drizzle 0.45 starts the transaction before its pool checkout cleanup.
  database.transaction = async (operation, config) => {
    const client = await pool.connect();
    let began = false;
    try {
      return await drizzle(client, { schema }).transaction((tx) => {
        began = true;
        return operation(tx);
      }, config);
    } catch (error) {
      // A failed BEGIN can precede the socket error that marks the client unusable.
      if (!began) pool.discard(client);
      throw error;
    } finally {
      pool.releaseClient(client);
    }
  };
  return database;
}

class PostgresRuntime implements DatabaseRuntime {
  private readonly database;

  constructor(
    private readonly pool: PostgresPool,
    private readonly connectionString: string,
    private readonly migrationLockWaitMs?: number,
  ) {
    this.database = createPostgresDrizzle(pool);
  }

  query<Row extends QueryRow = QueryRow>(sql: string, params: readonly unknown[] = []) {
    return query<Row>(this.pool, sql, params);
  }

  async transaction<T>(operation: (transaction: TransactionHandle) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const connection = new PostgresTransactionHandle(client, this.pool);
    try {
      await connection.query("begin");
      try {
        const result = await operation(connection);
        await connection.query("commit");
        return result;
      } catch (error) {
        try {
          await connection.query("rollback");
        } catch (rollbackError) {
          this.pool.discard(client);
          reportFailure(rollbackError, {
            operation: "database.postgres.transaction.rollback",
            component: "database",
          });
        }
        // The rollback value originated in this same generic transaction callback.
        // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
        if (error instanceof TransactionRollback) return error.result as T;
        throw error;
      }
    } finally {
      this.pool.releaseClient(client);
    }
  }

  drizzle() {
    // Drizzle's driver query-result generics are invariant; the shared public surface hides the
    // node-postgres result envelope while preserving the PostgreSQL-dialect query builders.
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    return this.database as unknown as DrizzleHandle;
  }

  async migrate(): Promise<void> {
    await runPostgresMigrations({
      connectionString: this.connectionString,
      migrationsFolder: MIGRATIONS_FOLDER,
      lockWaitMs: this.migrationLockWaitMs,
    });
  }

  async close(): Promise<void> {
    const started = performance.now();
    const stage = "database.close";
    logger.info({ stage, event: "start", elapsedMs: 0 }, "Database close started");
    let timer: NodeJS.Timeout | undefined;
    let outcome = "error";
    const ending = Promise.resolve()
      .then(() => this.pool.end())
      .then(
        () => "closed" as const,
        (error: unknown) => {
          reportFailure(error, {
            operation: "database.postgres.close",
            component: "database",
          });
          throw error;
        },
      );
    try {
      const deadline = Promise.withResolvers<"deadline">();
      timer = setTimeout(() => deadline.resolve("deadline"), 3000);
      outcome = await Promise.race([ending, deadline.promise]);
      if (outcome === "deadline") {
        reportFailure(new Error("PostgreSQL pool close exceeded the shutdown deadline"), {
          operation: "database.postgres.close",
          component: "database",
        });
      }
    } finally {
      clearTimeout(timer);
      logger.info(
        {
          stage,
          event: "end",
          elapsedMs: Math.round(performance.now() - started),
          outcome,
        },
        "Database close finished",
      );
    }
  }

  async withConnection<T>(operation: (connection: LockConnection) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      const result = await operation(new PostgresQueryHandle(client, this.pool));
      // Session state such as an advisory lock ended with the connection, so the operation ran
      // without what it asked for.
      if (this.pool.wasDropped(client)) {
        throw new DatabaseUnavailableError("database connection was lost during the operation");
      }
      return result;
    } finally {
      this.pool.releaseClient(client);
    }
  }
}

class PostgresQueryHandle implements TransactionHandle {
  constructor(
    private readonly client: PoolClient,
    private readonly pool: PostgresPool,
  ) {}

  query<Row extends QueryRow = QueryRow>(sql: string, params: readonly unknown[] = []) {
    return query<Row>(this.pool, sql, params, this.client);
  }

  drizzle() {
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    return drizzle(this.client, { schema }) as unknown as DrizzleHandle;
  }

  rollback(result: unknown): never {
    throw new TransactionRollback(result);
  }

  discard() {
    this.pool.discard(this.client);
  }
}

class PostgresTransactionHandle extends PostgresQueryHandle {}

async function ensureDatabaseExists(connectionString: string): Promise<void> {
  const targetPool = createPool(connectionString);
  try {
    await query(targetPool, "select 1", []);
    return;
  } catch (error) {
    if (!isMissingDatabaseError(error)) throw toDatabaseError(error);
  } finally {
    await targetPool.end();
  }

  const targetUrl = new URL(connectionString);
  const databaseName = basename(targetUrl.pathname);
  const postgresUrl = new URL(connectionString);
  postgresUrl.pathname = `/${DEFAULT_POSTGRES_DATABASE}`;
  const pool = createPool(postgresUrl.toString());
  try {
    const exists = await query(pool, "select 1 from pg_database where datname = $1", [
      databaseName,
    ]);
    if (exists.rowCount === 0)
      await query(pool, `create database ${quoteIdentifier(databaseName)}`, []);
  } catch (error) {
    throw toDatabaseError(error);
  } finally {
    await pool.end();
  }
}

function isMissingDatabaseError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "3D000";
}

async function query<Row extends QueryRow>(
  pool: PostgresPool,
  sql: string,
  params: readonly unknown[],
  client?: PoolClient,
): Promise<QueryResult<Row>> {
  const result = await pool.runQuery<Row>(client, sql, params);
  return { rows: result.rows, rowCount: result.rowCount ?? 0 };
}

function quoteIdentifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new Error(`invalid database name: ${value}`);
  return `"${value.replaceAll('"', '""')}"`;
}
