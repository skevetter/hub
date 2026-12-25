import assert from "node:assert/strict";
import type * as pg from "pg";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { runWithFailureTracking } from "../../../failures/index.js";
import { createLogger, logger } from "../../../logger.js";
import { FailureLogStream } from "../../../test-utils/failure-logs.js";
import {
  MIGRATION_LOCK_KEY,
  runPostgresMigrations,
  withoutQueryTimeout,
  type PostgresMigrationOptions,
} from "./migration-client.js";
import { DEFAULT_ACQUIRE_TIMEOUT_MS } from "./pool.js";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  query: vi.fn(),
  end: vi.fn(),
  on: vi.fn(),
  client: vi.fn(),
  migrate: vi.fn(),
  drizzle: vi.fn(),
}));

vi.mock("pg", async (importOriginal) => ({
  ...(await importOriginal<typeof pg>()),
  Client: class {
    constructor(options: unknown) {
      mocks.client(options);
    }
    connect = mocks.connect;
    query = mocks.query;
    end = mocks.end;
    on = mocks.on;
  },
}));
vi.mock("drizzle-orm/node-postgres", () => ({ drizzle: mocks.drizzle }));
vi.mock("drizzle-orm/node-postgres/migrator", () => ({ migrate: mocks.migrate }));
vi.mock("drizzle-orm/migrator", () => ({ readMigrationFiles: () => [] }));

const connectionString = "postgresql://user:pass@localhost/db?query_timeout=10&sslmode=require";
const options = { connectionString, migrationsFolder: "/migrations" };
const lockQuery = "select pg_advisory_lock(hashtextextended($1, 0))";
const timeoutQuery = "select set_config('lock_timeout', $1, false)";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.connect.mockResolvedValue(undefined);
  mocks.query.mockResolvedValue({ rows: [] });
  mocks.end.mockResolvedValue(undefined);
  mocks.migrate.mockResolvedValue(undefined);
  mocks.drizzle.mockReturnValue("database");
  vi.spyOn(logger, "info").mockImplementation(() => logger);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function trackedRun(input: PostgresMigrationOptions = options) {
  const stream = new FailureLogStream();
  const run = runWithFailureTracking(() => runPostgresMigrations(input), createLogger(stream));
  return { stream, run };
}

function rejectLock(error: Error, holder: () => Promise<unknown> = async () => ({ rows: [] })) {
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql === lockQuery) throw error;
    if (sql.includes("from pg_locks")) return holder();
    return { rows: [] };
  });
}

describe("withoutQueryTimeout", () => {
  it.each([
    ["postgresql://host/db", "postgresql://host/db"],
    ["postgresql://host/db?query_timeout=4", "postgresql://host/db"],
    ["postgresql://host/db?query_timeout=4&a=x%20y&b=%2F", "postgresql://host/db?a=x%20y&b=%2F"],
    ["postgresql://host/db?a=x%20y&query_timeout=4&b=%2F", "postgresql://host/db?a=x%20y&b=%2F"],
    ["postgresql://host/db?a=x%20y&b=%2F&query_timeout=4", "postgresql://host/db?a=x%20y&b=%2F"],
    [
      "postgresql://host/db?x_query_timeout=1&query_timeout=4",
      "postgresql://host/db?x_query_timeout=1",
    ],
    ["postgresql://host/db?&a=1&&query_timeout=4&", "postgresql://host/db?&a=1&&"],
  ])("removes only the timeout from %s", (input, expected) => {
    assert.equal(withoutQueryTimeout(input), expected);
  });
});

describe("runPostgresMigrations", () => {
  it.each([
    [options, 300_000, 30_000],
    [{ ...options, lockWaitMs: 123, statementLockWaitMs: 456 }, 123, 456],
  ])("sets timeouts and locks before migrating", async (input, lockWait, statementWait) => {
    await runPostgresMigrations(input);
    assert.deepEqual(mocks.client.mock.calls, [
      [
        {
          connectionString: "postgresql://user:pass@localhost/db?sslmode=require",
          connectionTimeoutMillis: DEFAULT_ACQUIRE_TIMEOUT_MS,
        },
      ],
    ]);
    assert.deepEqual(mocks.query.mock.calls, [
      ["set statement_timeout = 0"],
      [timeoutQuery, [`${lockWait}ms`]],
      [lockQuery, [MIGRATION_LOCK_KEY]],
      [timeoutQuery, [`${statementWait}ms`]],
      ["select created_at from drizzle.__drizzle_migrations"],
    ]);
    assert.deepEqual(mocks.migrate.mock.calls, [["database", { migrationsFolder: "/migrations" }]]);
    const connect = mocks.connect.mock.invocationCallOrder[0];
    const firstQuery = mocks.query.mock.invocationCallOrder[0];
    const lastQuery = mocks.query.mock.invocationCallOrder[3];
    const migrate = mocks.migrate.mock.invocationCallOrder[0];
    const end = mocks.end.mock.invocationCallOrder[0];
    assert.ok(connect && firstQuery && lastQuery && migrate && end);
    assert.ok(connect < firstQuery);
    assert.ok(lastQuery < migrate);
    assert.ok(migrate < end);
    assert.equal(mocks.end.mock.calls.length, 1);
  });

  it("waits for connection and the first query before proceeding", async () => {
    let resolveConnect = () => {};
    let resolveQuery = () => {};
    mocks.connect.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveConnect = resolve;
      }),
    );
    mocks.query.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveQuery = resolve;
      }),
    );

    const run = runPostgresMigrations(options);
    const drained = run.catch(() => undefined);
    try {
      assert.equal(mocks.query.mock.calls.length, 0);
      resolveConnect();
      await Promise.resolve();
      assert.deepEqual(mocks.query.mock.calls, [["set statement_timeout = 0"]]);
      resolveQuery();
      await run;
      assert.equal(mocks.query.mock.calls.length, 5);
    } finally {
      resolveConnect();
      resolveQuery();
      await drained;
    }
  });

  it("describes the lock holder on timeout", async () => {
    const error = Object.assign(new Error("lock"), { code: "55P03" });
    rejectLock(error, async () => ({
      rows: [{ pid: 42, state: "active", query_start: new Date("2025-01-02T03:04:05Z") }],
    }));
    const { run } = trackedRun({ ...options, lockWaitMs: 123 });
    await assert.rejects(
      run,
      /Timed out after 123 ms.*backend pid 42.*state active.*2025-01-02T03:04:05.000Z/u,
    );
    assert.equal(mocks.migrate.mock.calls.length, 0);
    assert.equal(mocks.end.mock.calls.length, 1);
  });

  it.each(["empty", "error"])("uses an unknown holder when lookup is %s", async (result) => {
    rejectLock(Object.assign(new Error("lock"), { code: "55P03" }), async () => {
      if (result === "error") throw new Error("lookup");
      return { rows: [] };
    });
    const { run } = trackedRun();
    await assert.rejects(run, /held by an unknown session/u);
    assert.equal(mocks.migrate.mock.calls.length, 0);
    assert.equal(mocks.end.mock.calls.length, 1);
  });

  it("rethrows other lock errors unchanged", async () => {
    const error = Object.assign(new Error("lock failed"), { code: "57014" });
    rejectLock(error);
    const { run } = trackedRun();
    await assert.rejects(run, (actual) => actual === error);
    assert.equal(mocks.migrate.mock.calls.length, 0);
    assert.equal(mocks.end.mock.calls.length, 1);
  });

  it.each([false, true])(
    "reports migration failure and closes the client (end fails: %s)",
    async (endFails) => {
      const error = new Error("migration failed");
      mocks.migrate.mockRejectedValue(error);
      if (endFails) mocks.end.mockRejectedValue(new Error("end failed"));
      const { stream, run } = trackedRun();
      await assert.rejects(run, (actual) => actual === error);
      assert.equal(mocks.end.mock.calls.length, 1);
      assert.equal(stream.failures().length, endFails ? 2 : 1);
    },
  );

  it("scrubs plain and encoded passwords from connection failure records", async () => {
    const password = "canary-secret@unique";
    const encoded = encodeURIComponent(password);
    const input = { ...options, connectionString: `postgresql://user:${encoded}@localhost/db` };
    const error = new Error(`connection failed ${password} ${encoded}`);
    error.stack = `Error: connection failed\n    at connect (/tmp/${password}/${encoded}.js:1:1)`;
    mocks.connect.mockRejectedValue(error);
    const { stream, run } = trackedRun(input);
    await assert.rejects(run);
    assert.equal(stream.failures().length, 1);
    assert.equal(stream.text().includes(password), false);
    assert.equal(stream.text().includes(encoded), false);
    assert.match(stream.text(), /connect.*Redacted/u);
    assert.equal(mocks.end.mock.calls.length, 1);
  });
});
