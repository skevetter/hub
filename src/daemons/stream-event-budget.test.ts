import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { idleRefreshInterval, StreamEventBudget } from "./stream-event-budget.js";

const at = (ms: number) => new Date(ms);

describe("stream event budget", () => {
  it("refreshes a quarter into a short idle timeout and every 15 seconds at most", () => {
    assert.equal(idleRefreshInterval(20_000), 5_000);
    assert.equal(idleRefreshInterval(10 * 60_000), 15_000);
  });

  it("covers repeatable events inside the interval only", () => {
    const budget = new StreamEventBudget();
    assert.equal(budget.coversIdleRefresh("a", "timeline", at(0)), false);
    budget.noteIdleRefresh("a", at(0), 10 * 60_000);
    assert.equal(budget.coversIdleRefresh("a", "timeline", at(14_999)), true);
    assert.equal(budget.coversIdleRefresh("a", "attention_required", at(1)), true);
    assert.equal(budget.coversIdleRefresh("a", "timeline", at(15_000)), false);
    assert.equal(budget.coversIdleRefresh("b", "timeline", at(1)), false);
  });

  it.each([
    "thread_started",
    "turn_started",
    "turn_completed",
    "turn_failed",
    "turn_canceled",
    "permission_requested",
    "permission_resolved",
  ])("never skips %s", (type) => {
    const budget = new StreamEventBudget();
    budget.noteIdleRefresh("a", at(0), 60_000);
    assert.equal(budget.coversIdleRefresh("a", type, at(1)), false);
  });

  it("forgets an execution it releases", () => {
    const budget = new StreamEventBudget();
    budget.noteIdleRefresh("a", at(0), 60_000);
    budget.awaitArchive("a");
    budget.release("a");
    assert.equal(budget.coversIdleRefresh("a", "timeline", at(1)), false);
    assert.equal(budget.awaitsArchive("a"), false);
  });
});
