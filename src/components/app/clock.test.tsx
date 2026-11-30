import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, it, vi } from "vitest";
import { currentMinute, subscribeToMinutes, subscribeUntil, useBefore, useNow } from "./clock.js";

afterEach(() => vi.useRealTimers());

function Before({ deadline }: { deadline: number }) {
  return <span>{useBefore(deadline) ? "before" : "after"}</span>;
}

function Now() {
  return <span>{String(useNow())}</span>;
}

describe("clock hooks on the server", () => {
  it("renders the deadline state and the current minute without a subscription", () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:03:30.000Z") });
    const at = Date.now();
    assert.match(renderToStaticMarkup(<Before deadline={at + 1} />), /before/u);
    assert.match(renderToStaticMarkup(<Before deadline={at} />), /after/u);
    assert.match(renderToStaticMarkup(<Before deadline={Number.NaN} />), /after/u);
    assert.match(
      renderToStaticMarkup(<Now />),
      new RegExp(String(Date.parse("2026-11-16T12:03:00.000Z")), "u"),
    );
  });
});

describe("clock", () => {
  it("rounds the current time down to the minute", () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:03:59.999Z") });
    assert.equal(currentMinute(), Date.parse("2026-11-16T12:03:00.000Z"));
  });

  it("notifies once a minute until unsubscribed", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:00:00.000Z") });
    const notify = vi.fn();
    const stop = subscribeToMinutes(notify);
    await vi.advanceTimersByTimeAsync(180_000);
    assert.equal(notify.mock.calls.length, 3);
    stop();
    await vi.advanceTimersByTimeAsync(180_000);
    assert.equal(notify.mock.calls.length, 3);
  });

  it("notifies when the deadline passes and not before", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:00:00.000Z") });
    const notify = vi.fn();
    subscribeUntil(Date.now() + 5000, notify);
    await vi.advanceTimersByTimeAsync(4999);
    assert.equal(notify.mock.calls.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(notify.mock.calls.length, 1);
  });

  it("stays quiet for a past or invalid deadline", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:00:00.000Z") });
    const notify = vi.fn();
    subscribeUntil(Date.now() - 1, notify);
    subscribeUntil(Number.NaN, notify);
    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(notify.mock.calls.length, 0);
  });

  it("waits out a deadline beyond the longest timer delay", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:00:00.000Z") });
    const notify = vi.fn();
    const days = 30 * 86_400_000;
    subscribeUntil(Date.now() + days, notify);
    await vi.advanceTimersByTimeAsync(days - 1);
    const early = notify.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(notify.mock.calls.length, early + 1);
    const settled = notify.mock.calls.length;
    await vi.advanceTimersByTimeAsync(days);
    assert.equal(notify.mock.calls.length, settled);
  });

  it("stops the timer when unsubscribed", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:00:00.000Z") });
    const notify = vi.fn();
    const stop = subscribeUntil(Date.now() + 5000, notify);
    stop();
    await vi.advanceTimersByTimeAsync(10_000);
    assert.equal(notify.mock.calls.length, 0);
  });
});
