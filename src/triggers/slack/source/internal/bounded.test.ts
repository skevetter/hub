import { afterEach, expect, it, vi } from "vitest";
import { awaitBounded } from "./bounded.js";

afterEach(() => {
  vi.useRealTimers();
});

it("returns completed work and removes its timer and abort listener", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const remove = vi.spyOn(controller.signal, "removeEventListener");
  const result = await awaitBounded(Promise.resolve("done"), {
    timeoutMs: 100,
    signal: controller.signal,
  });
  expect(result).toEqual({ status: "done", value: "done" });
  expect(vi.getTimerCount()).toBe(0);
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
});

it("times out and handles a late rejection", async () => {
  vi.useFakeTimers();
  const work = Promise.withResolvers<string>();
  const controller = new AbortController();
  const remove = vi.spyOn(controller.signal, "removeEventListener");
  const result = awaitBounded(work.promise, { timeoutMs: 100, signal: controller.signal });
  await vi.advanceTimersByTimeAsync(100);
  expect(await result).toEqual({ status: "timeout" });
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  work.reject(new Error("late failure"));
  await Promise.resolve();
});

it("stops waiting on abort and clears the timer and listener", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const remove = vi.spyOn(controller.signal, "removeEventListener");
  const result = awaitBounded(new Promise<string>(() => undefined), {
    timeoutMs: 100,
    signal: controller.signal,
  });
  controller.abort();
  expect(await result).toEqual({ status: "aborted" });
  expect(vi.getTimerCount()).toBe(0);
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
});

it("handles an already aborted signal and a late rejection", async () => {
  const controller = new AbortController();
  controller.abort();
  const work = Promise.withResolvers<string>();
  const result = awaitBounded(work.promise, { timeoutMs: 100, signal: controller.signal });
  expect(await result).toEqual({ status: "aborted" });
  work.reject(new Error("late failure"));
  await Promise.resolve();
});

it("propagates a rejection before the deadline", async () => {
  const failure = new Error("failure");
  await expect(
    awaitBounded(Promise.reject(failure), {
      timeoutMs: 100,
      signal: new AbortController().signal,
    }),
  ).rejects.toBe(failure);
});
