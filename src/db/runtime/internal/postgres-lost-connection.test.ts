import assert from "node:assert/strict";
import { beforeEach, describe, it, vi } from "vitest";
import { DatabaseUnavailableError } from "../../errors.js";
import { createPostgresRuntime } from "./postgres.js";

const createPool = vi.hoisted(() => vi.fn());
vi.mock("./pool.js", () => ({ createPool }));

const client = { id: "client" };

function fakePool(options: { dropped: boolean; failOn?: string }) {
  const pool = {
    runQuery: vi.fn((_client: unknown, sql: string) =>
      options.failOn !== undefined && sql.includes(options.failOn)
        ? Promise.reject(new Error("connection lost"))
        : Promise.resolve({ rows: [], rowCount: 0 }),
    ),
    connect: vi.fn().mockResolvedValue(client),
    releaseClient: vi.fn(),
    discard: vi.fn(),
    wasDropped: vi.fn().mockReturnValue(options.dropped),
    end: vi.fn().mockResolvedValue(undefined),
    options: {},
  };
  createPool.mockReturnValue(pool);
  return pool;
}

describe("PostgreSQL runtime after a lost connection", () => {
  beforeEach(() => {
    createPool.mockReset();
  });

  it("fails an operation whose connection failed and still releases the client", async () => {
    const pool = fakePool({ dropped: true });
    const { locks } = await createPostgresRuntime("postgresql://127.0.0.1/test");

    await assert.rejects(
      locks.withLock("key", () => Promise.resolve("done")),
      DatabaseUnavailableError,
    );

    assert.deepEqual(pool.releaseClient.mock.calls, [[client]]);
  });

  it("returns the result of an operation on a healthy connection", async () => {
    fakePool({ dropped: false });
    const { locks } = await createPostgresRuntime("postgresql://127.0.0.1/test");

    assert.equal(await locks.withLock("key", () => Promise.resolve("done")), "done");
  });

  it("closes a connection whose advisory unlock failed and keeps the result", async () => {
    const pool = fakePool({ dropped: false, failOn: "pg_advisory_unlock" });
    const { locks } = await createPostgresRuntime("postgresql://127.0.0.1/test");

    assert.equal(await locks.withLock("key", () => Promise.resolve("done")), "done");

    assert.deepEqual(pool.discard.mock.calls, [[client]]);
    assert.deepEqual(pool.releaseClient.mock.calls, [[client]]);
  });

  it("keeps a connection whose advisory unlock succeeded", async () => {
    const pool = fakePool({ dropped: false });
    const { locks } = await createPostgresRuntime("postgresql://127.0.0.1/test");

    await locks.withLock("key", () => Promise.resolve("done"));

    assert.deepEqual(pool.discard.mock.calls, []);
  });

  it("closes a client whose rollback failed and keeps the original error", async () => {
    const pool = fakePool({ dropped: false, failOn: "rollback" });
    const { runtime } = await createPostgresRuntime("postgresql://127.0.0.1/test");
    const original = new Error("operation failed");

    await assert.rejects(
      runtime.transaction(() => Promise.reject(original)),
      original,
    );

    assert.deepEqual(pool.discard.mock.calls, [[client]]);
    assert.deepEqual(pool.releaseClient.mock.calls, [[client]]);
  });

  it("marks a temporary DNS failure when acquiring a transaction client", async () => {
    const pool = fakePool({ dropped: false });
    const { runtime } = await createPostgresRuntime("postgresql://127.0.0.1/test");
    const cause = Object.assign(new Error("lookup failed"), { code: "EAI_AGAIN" });
    pool.connect.mockRejectedValueOnce(cause);
    const operation = vi.fn();

    await assert.rejects(runtime.transaction(operation), {
      name: "DatabaseUnavailableError",
      cause,
    });
    assert.equal(operation.mock.calls.length, 0);
  });

  it("marks PostgreSQL query failures without marking transaction callback failures", async () => {
    const pool = fakePool({ dropped: false });
    const { runtime } = await createPostgresRuntime("postgresql://127.0.0.1/test");
    const cause = Object.assign(new Error("network unreachable"), { code: "ENETUNREACH" });
    pool.runQuery.mockRejectedValueOnce(cause);
    await assert.rejects(runtime.query("select 1"), { name: "DatabaseUnavailableError", cause });

    const callbackFailure = new TypeError("fetch failed", { cause });
    await assert.rejects(
      runtime.transaction(() => Promise.reject(callbackFailure)),
      (error) => {
        assert.equal(error, callbackFailure);
        return true;
      },
    );
  });
});
