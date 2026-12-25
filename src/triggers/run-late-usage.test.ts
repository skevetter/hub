import { afterEach, describe, expect, it, vi } from "vitest";
import { awaitsLateUsage, pollLateUsage } from "./run-late-usage.js";

const now = Date.parse("2026-12-25T12:00:00Z");

function run(completedAt: string | null, status = "succeeded", hasAgent = true) {
  return { status, completedAt, hasAgent };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a finished run whose agent has yet to say what it cost", () => {
  it("is read again when it has only just finished", () => {
    expect(awaitsLateUsage(run("2026-12-25T11:59:50Z"), now)).toBe(true);
    // The page still holds the read taken while the run was going.
    expect(awaitsLateUsage(run(null, "failed"), now)).toBe(true);
  });

  it("is left alone while running, long after, or with no agent", () => {
    expect(awaitsLateUsage(run(null, "running"), now)).toBe(false);
    expect(awaitsLateUsage(run("2026-12-25T11:00:00Z"), now)).toBe(false);
    expect(awaitsLateUsage(run("2026-12-25T11:59:50Z", "succeeded", false), now)).toBe(false);
  });

  it("is read for two minutes and no longer", () => {
    vi.useFakeTimers();
    const refresh = vi.fn<() => void>();
    pollLateUsage(refresh);

    vi.advanceTimersByTime(10 * 60_000);

    expect(refresh.mock.calls.length).toBeGreaterThanOrEqual(23);
    expect(refresh.mock.calls.length).toBeLessThanOrEqual(24);
  });
});
