import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import { createTestDatabase, testDatabaseRuntime } from "./embedded.js";

describe("a test database under fake timers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("adds none of its own, so a test counts only the code's timers", async () => {
    vi.useFakeTimers();
    const runtime = testDatabaseRuntime(await createTestDatabase());
    // Writing leaves statistics to report, which is when Postgres arms its timer.
    await runtime.query("create temporary table timer_probe (id int)");
    await runtime.query("insert into timer_probe values (1)");
    await runtime.query("select * from timer_probe");
    assert.equal(vi.getTimerCount(), 0);
  });
});
