import { afterEach, describe, expect, it, vi } from "vitest";
import { UpstreamFailure } from "../failures/index.js";
import { nextTerminalNotificationAttempt } from "./terminal-notification-retry.js";

const now = new Date("2026-08-05T12:00:00Z");
const transient = new Error("unavailable");

describe("terminal notification retry", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    [1, 7_500],
    [2, 15_000],
    [6, 240_000],
    [7, 450_000],
  ])("uses half the capped exponential delay with zero jitter after attempt %d", (attempts, ms) => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    expect(nextTerminalNotificationAttempt(transient, attempts, now)).toEqual({
      abandon: false,
      retryAt: new Date(now.getTime() + ms),
    });
  });

  it("adds jitter to half the delay", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    expect(nextTerminalNotificationAttempt(transient, 1, now)).toEqual({
      abandon: false,
      retryAt: new Date(now.getTime() + 11_250),
    });
  });

  it("waits for the longer of the provider delay and the local backoff", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const failure = new UpstreamFailure("rate limited", "rateLimited", { retryAfterMs: 120_000 });
    expect(nextTerminalNotificationAttempt(failure, 1, now)).toEqual({
      abandon: false,
      retryAt: new Date(now.getTime() + 120_000),
    });
    expect(nextTerminalNotificationAttempt(failure, 7, now)).toEqual({
      abandon: false,
      retryAt: new Date(now.getTime() + 450_000),
    });
  });

  it.each(["99999999999999999", "1e10", "3600.001"])(
    "abandons when Retry-After is %s seconds",
    (seconds) => {
      const failure = new UpstreamFailure("rate limited", "rateLimited", {
        retryAfterMs: Number(seconds) * 1_000,
      });
      expect(nextTerminalNotificationAttempt(failure, 1, now)).toEqual({ abandon: true });
    },
  );

  it.each([NaN, Infinity, -1])(
    "never schedules an invalid provider delay of %s",
    (retryAfterMs) => {
      const failure = new UpstreamFailure("rate limited", "rateLimited", { retryAfterMs });
      expect(nextTerminalNotificationAttempt(failure, 1, now)).toEqual({ abandon: true });
    },
  );

  it("retries at the requested time when the provider asks for exactly 3600 seconds", () => {
    const failure = new UpstreamFailure("rate limited", "rateLimited", { retryAfterMs: 3_600_000 });
    expect(nextTerminalNotificationAttempt(failure, 1, now)).toEqual({
      abandon: false,
      retryAt: new Date(now.getTime() + 3_600_000),
    });
  });

  it("abandons after a permanent failure or the eighth attempt", () => {
    const denied = new UpstreamFailure("forbidden", "forbidden");
    expect(nextTerminalNotificationAttempt(denied, 1, now)).toEqual({ abandon: true });
    expect(nextTerminalNotificationAttempt(transient, 8, now)).toEqual({ abandon: true });
  });
});
