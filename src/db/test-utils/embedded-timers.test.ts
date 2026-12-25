import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, it, vi } from "vitest";
import { createTestDatabase, testDatabaseRuntime } from "./embedded.js";

type Query = (sql: string) => Promise<unknown>;

async function writeAndRead(query: Query): Promise<void> {
  // Writing leaves statistics to report, which is when Postgres arms its timer.
  await query("create temporary table timer_probe (id int)");
  await query("insert into timer_probe values (1)");
  await query("select * from timer_probe");
}

describe("a database under fake timers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("adds no timers from a test database", async () => {
    vi.useFakeTimers();
    const runtime = testDatabaseRuntime(await createTestDatabase());
    await writeAndRead((sql) => runtime.query(sql));
    assert.equal(vi.getTimerCount(), 0);
  });

  it("adds no timers from a PGlite that the test utilities did not open", async () => {
    vi.useFakeTimers();
    const client = new PGlite();
    await writeAndRead((sql) => client.query(sql));
    assert.equal(vi.getTimerCount(), 0);
    vi.useRealTimers();
    await client.close();
  });

  it("still counts the timers of the code under test", () => {
    vi.useFakeTimers();
    const timer = setTimeout(() => undefined, 10);
    assert.equal(vi.getTimerCount(), 1);
    clearTimeout(timer);
    assert.equal(vi.getTimerCount(), 0);
  });
});
