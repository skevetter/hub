import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import {
  createDiscordIdentifyThrottler,
  type GatewayInformationSource,
} from "./gateway-strategy.js";

afterEach(() => {
  vi.useRealTimers();
});

function managerWith(
  fetchGatewayInformation: GatewayInformationSource["fetchGatewayInformation"],
): GatewayInformationSource {
  return { fetchGatewayInformation };
}

function gatewayInformation(maxConcurrency: number) {
  return { session_start_limit: { max_concurrency: maxConcurrency } };
}

it("fetches gateway information again after a failed throttler build", async () => {
  const fetchGatewayInformation = vi
    .fn<GatewayInformationSource["fetchGatewayInformation"]>()
    .mockRejectedValueOnce(new Error("discovery failed"))
    .mockResolvedValue(gatewayInformation(1));
  const manager = managerWith(fetchGatewayInformation);
  const build = createDiscordIdentifyThrottler(new AbortController().signal);

  await assert.rejects(build(manager), { message: "discovery failed" });
  const throttler = await build(manager);
  await throttler.waitForIdentify(0, new AbortController().signal);

  assert.equal(fetchGatewayInformation.mock.calls.length, 2);
  assert.equal(await build(manager), throttler);
});

it.each([0, Number.NaN, -3, 1.5])(
  "keeps shards in one bucket when max_concurrency is %s",
  async (maxConcurrency) => {
    vi.useFakeTimers();
    const build = createDiscordIdentifyThrottler(new AbortController().signal);
    const throttler = await build(managerWith(async () => gatewayInformation(maxConcurrency)));
    const signal = new AbortController().signal;
    await throttler.waitForIdentify(0, signal);

    let second = false;
    const waiting = (async () => {
      await throttler.waitForIdentify(1, signal);
      second = true;
    })();
    await vi.advanceTimersByTimeAsync(4_999);
    assert.equal(second, false);
    await vi.advanceTimersByTimeAsync(1_501);
    await waiting;
    assert.equal(second, true);
  },
);
