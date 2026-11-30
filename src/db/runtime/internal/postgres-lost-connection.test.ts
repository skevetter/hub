import assert from "node:assert/strict";
import { beforeEach, describe, it, vi } from "vitest";
import { DatabaseUnavailableError } from "../../errors.js";
import { createPostgresRuntime } from "./postgres.js";

const createPool = vi.hoisted(() => vi.fn());
vi.mock("./pool.js", () => ({ createPool }));

const client = { id: "client" };

function fakePool(options: { failed: boolean; failOn?: string }) {
  const pool = {
    runQuery: vi.fn((_client: unknown, sql: string) =>
      sql === options.failOn
        ? Promise.reject(new Error("connection lost"))
        : Promise.resolve({ rows: [], rowCount: 0 }),
    ),
    connect: vi.fn().mockResolvedValue(client),
    releaseClient: vi.fn(),
    discard: vi.fn(),
    hasFailed: vi.fn().mockReturnValue(options.failed),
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
    const pool = fakePool({ failed: true });
    const { locks } = await createPostgresRuntime("postgresql://127.0.0.1/test");

    await assert.rejects(
      locks.withLock("key", () => Promise.resolve("done")),
      DatabaseUnavailableError,
    );

    assert.deepEqual(pool.releaseClient.mock.calls, [[client]]);
  });

  it("returns the result of an operation on a healthy connection", async () => {
    fakePool({ failed: false });
    const { locks } = await createPostgresRuntime("postgresql://127.0.0.1/test");

    assert.equal(await locks.withLock("key", () => Promise.resolve("done")), "done");
  });

  it("closes a client whose rollback failed and keeps the original error", async () => {
    const pool = fakePool({ failed: false, failOn: "rollback" });
    const { runtime } = await createPostgresRuntime("postgresql://127.0.0.1/test");
    const original = new Error("operation failed");

    await assert.rejects(
      runtime.transaction(() => Promise.reject(original)),
      original,
    );

    assert.deepEqual(pool.discard.mock.calls, [[client]]);
    assert.deepEqual(pool.releaseClient.mock.calls, [[client]]);
  });
});
