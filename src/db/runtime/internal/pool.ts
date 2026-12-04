import { AsyncLocalStorage } from "node:async_hooks";
import { Pool } from "pg";
import type { PoolClient, QueryResultRow } from "pg";
import { DatabaseUnavailableError, markPostgresUnavailable } from "../../errors.js";
import { reportFailure } from "../../../failures/index.js";
import { errorForLog } from "../../../logger.js";

const QUERY_DEADLINE_MS = 3_000;
export const DEFAULT_POOL_MAX = 10;
export const DEFAULT_ACQUIRE_TIMEOUT_MS = QUERY_DEADLINE_MS;

export interface PostgresPoolOptions {
  /** Most connections the pool opens. */
  max?: number;
  /** How long a caller waits for a free connection. Queries keep their own 3 second limit. */
  acquireTimeoutMs?: number;
  /** How long startup waits for another machine's migration to finish. */
  migrationLockWaitMs?: number;
}

/** @package */
export function createPool(
  connectionString: string,
  options: PostgresPoolOptions = {},
): PostgresPool {
  return new PostgresPool(connectionString, options);
}

/** @package */
export class PostgresPool extends Pool {
  private readonly scrubValues: string[];
  private readonly queryPhase = new AsyncLocalStorage<{ value: "acquire" | "query" }>();
  /** Clients that are closed on release instead of being reused. */
  private readonly unusableClients = new WeakSet<PoolClient>();
  /** Clients whose connection reported an error while checked out. */
  private readonly droppedClients = new WeakSet<PoolClient>();

  constructor(connectionString: string, options: PostgresPoolOptions = {}) {
    super({
      connectionString,
      max: options.max ?? DEFAULT_POOL_MAX,
      connectionTimeoutMillis: options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS,
      query_timeout: QUERY_DEADLINE_MS,
      statement_timeout: QUERY_DEADLINE_MS,
    });
    const url = new URL(connectionString);
    this.scrubValues = [connectionString, url.password, decodeURIComponent(url.password)];

    // The observer forwards pg's receiver through Reflect.apply.
    // oxlint-disable-next-line typescript-eslint/unbound-method
    this.connect = observe(this.connect, (started) => {
      const phase = this.queryPhase.getStore();
      return (error) => {
        if (error) {
          markPostgresUnavailable(error);
          this.failure(error, "acquire", started);
        } else if (phase !== undefined) phase.value = "query";
      };
    });
    this.on("connect", (client) => {
      // oxlint-disable-next-line typescript-eslint/unbound-method
      client.query = observe(client.query, (started, args) => (error) => {
        if (!error) return;
        markPostgresUnavailable(error, this.wasDropped(client));
        if (isReadTimeout(error)) this.unusableClients.add(client);
        this.failure(error, "query", started, queryScrubValues(args));
      });
    });
    this.trackClientErrors();
    // Release async context tracking when the owning pool finishes closing.
    // oxlint-disable-next-line typescript-eslint/unbound-method
    this.end = observe(this.end, () => () => this.queryPhase.disable());
  }

  /**
   * pg-pool listens for client errors only while a client is idle. A connection that drops while
   * a client is checked out would emit an unhandled 'error' and end the process, so every client
   * keeps a listener of its own for that time.
   */
  private trackClientErrors() {
    const idleSince = new WeakMap<PoolClient, number>();
    const acquiredAt = new WeakMap<PoolClient, number>();
    this.on("connect", (client) => {
      client.on("error", (error) => {
        if (idleSince.has(client)) return;
        markPostgresUnavailable(error);
        // pg can report the same drop twice, once for the server's message and once for the socket.
        const alreadyReported = this.droppedClients.has(client);
        this.droppedClients.add(client);
        this.unusableClients.add(client);
        if (alreadyReported) return;
        this.failure(error, "checkedOut", acquiredAt.get(client) ?? performance.now());
        reportFailure(error, { operation: "database.postgres.client", component: "database" });
      });
    });
    this.on("release", (_error, client) => idleSince.set(client, performance.now()));
    this.on("acquire", (client) => {
      idleSince.delete(client);
      acquiredAt.set(client, performance.now());
    });
    this.on("error", (error, client) => {
      this.failure(error, "idle", idleSince.get(client) ?? performance.now());
      reportFailure(error, { operation: "database.postgres.pool", component: "database" });
    });
  }

  /** Close a checked-out client on release instead of returning it to the pool. */
  discard(client: PoolClient): void {
    this.unusableClients.add(client);
  }

  /** Whether the client's connection dropped while checked out. */
  wasDropped(client: PoolClient): boolean {
    return this.droppedClients.has(client);
  }

  /** Return a checked-out client, closing it instead when it can no longer be trusted. */
  releaseClient(client: PoolClient): void {
    client.release(this.unusableClients.has(client));
  }

  private failure(
    error: unknown,
    phase: "acquire" | "query" | "idle" | "checkedOut",
    started: number,
    scrubValues: readonly string[] = [],
  ) {
    if (error instanceof Error) {
      // PostgreSQL messages quote user values and identifiers. Never log those, SQL text,
      // parameters, detail, or the pg error's client (which contains connection credentials).
      const diagnosticMessage = error.message
        .replace(/\b(?:postgres(?:ql)?):\/\/\S+/giu, "[Redacted]")
        .replace(/"(?:[^"\\]|\\.|"")*"|'(?:[^'\\]|\\.|'')*'/gu, "[Redacted]");
      errorForLog(error, {
        diagnosticMessage,
        scrubValues: [...this.scrubValues, ...scrubValues],
        diagnostic: {
          phase,
          elapsedMs: Math.round(performance.now() - started),
          pool: { total: this.totalCount, idle: this.idleCount, waiting: this.waitingCount },
        },
      });
    }
  }

  async runQuery<Row extends QueryResultRow>(
    client: PoolClient | undefined,
    sql: string,
    params: readonly unknown[],
  ) {
    const started = performance.now();
    const phase: { value: "acquire" | "query" } = {
      value: client === undefined ? "acquire" : "query",
    };
    let timeout: NodeJS.Timeout | undefined;
    const operation = this.queryPhase.run(phase, () =>
      (client ?? this).query<Row>(sql, [...params]),
    );
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            const error = new DatabaseUnavailableError("database query timed out");
            // The statement may still be running on this connection.
            if (client !== undefined) this.unusableClients.add(client);
            this.failure(error, phase.value, started);
            reject(error);
          }, QUERY_DEADLINE_MS);
        }),
      ]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }
}

/** Preserve pg's callback and promise overloads, including pool.query's internal callbacks. */
function observe<T extends (...args: never[]) => unknown>(
  operation: T,
  onStart: (started: number, args: unknown[]) => (error: unknown) => void,
): T {
  return new Proxy(operation, {
    apply(target, receiver: unknown, args: unknown[]) {
      const settled = onStart(performance.now(), args);
      const callback = args.at(-1);
      if (typeof callback === "function") {
        args[args.length - 1] = (...results: unknown[]) => {
          settled(results[0]);
          const result: unknown = Reflect.apply(callback, undefined, results);
          return result;
        };
      }
      try {
        const result: unknown = Reflect.apply(target, receiver, args);
        if (result instanceof Promise) {
          return result.then(
            (value: unknown) => {
              settled(undefined);
              return value;
            },
            (error: unknown) => {
              settled(error);
              throw error;
            },
          );
        }
        return result;
      } catch (error) {
        settled(error);
        throw error;
      }
    },
  });
}

/** pg gives up waiting but leaves the statement running on the connection. */
function isReadTimeout(error: unknown): boolean {
  return error instanceof Error && error.message === "Query read timeout";
}

function queryScrubValues(args: unknown[]): string[] {
  const config = args[0];
  const values: unknown =
    typeof config === "object" && config !== null && "values" in config ? config.values : args[1];
  return Array.isArray(values)
    ? values.filter((value: unknown): value is string => typeof value === "string")
    : [];
}
