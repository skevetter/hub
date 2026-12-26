import { expect, test } from "vitest";
import { watchEventLoopStalls, type EventLoopStall } from "./event-loop-stall.js";

test("reports code that held the event loop, and the processor time it used", async () => {
  const stalls: EventLoopStall[] = [];
  const stop = watchEventLoopStalls((stall) => stalls.push(stall));
  try {
    const until = performance.now() + 1_800;
    while (performance.now() < until);
    await new Promise((resolve) => setTimeout(resolve, 600));
  } finally {
    stop();
  }
  expect(stalls).toHaveLength(1);
  expect(stalls[0]?.stalledMs).toBeGreaterThanOrEqual(1_000);
  expect(stalls[0]?.cpuMs).toBeGreaterThan(0);
});
