import { expect, test } from "vitest";
import { meterUsage, type ExecutionUsage, type UsageReading } from "./usage-meter.js";

function fold(readings: UsageReading[], start: ExecutionUsage | null = null) {
  return readings.reduce<ExecutionUsage | null>(
    (usage, reading) => meterUsage(usage, reading, false),
    start,
  );
}

const ended = (provider: string, usage?: Record<string, number>): UsageReading => ({
  kind: "turn_ended",
  provider,
  usage,
});
const updated = (provider: string, usage: Record<string, number>): UsageReading => ({
  kind: "usage_updated",
  provider,
  usage,
});

test("adds the tokens of each Claude turn and takes the running cost as it stands", () => {
  const usage = fold([
    ended("claude", { inputTokens: 10, outputTokens: 4, totalCostUsd: 0.2 }),
    ended("claude", { inputTokens: 5, outputTokens: 1, totalCostUsd: 0.3 }),
  ]);
  expect(usage).toMatchObject({ inputTokens: 15, outputTokens: 5, costUsd: 0.3 });
});

test("charges a continued session only for what this execution added", () => {
  const usage = fold([
    { kind: "before_prompt", usage: { totalCostUsd: 1 } },
    ended("claude", { inputTokens: 10, outputTokens: 4, totalCostUsd: 1.25 }),
  ]);
  expect(usage?.costUsd).toBeCloseTo(0.25);
});

test("takes the whole cost when the running total restarted below where it stood", () => {
  const usage = fold([
    { kind: "before_prompt", usage: { totalCostUsd: 1 } },
    ended("claude", { inputTokens: 1, outputTokens: 1, totalCostUsd: 0.4 }),
  ]);
  expect(usage?.costUsd).toBeCloseTo(0.4);
});

test("counts each Codex request once and reports no cost", () => {
  const first = { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 };
  const second = { inputTokens: 150, cachedInputTokens: 90, outputTokens: 30 };
  const usage = fold([updated("codex", first), updated("codex", second), ended("codex", second)]);
  expect(usage).toMatchObject({
    inputTokens: 250,
    cachedInputTokens: 130,
    outputTokens: 50,
    costUsd: null,
  });
});

test("reads Pi figures as session totals", () => {
  const usage = fold([
    { kind: "before_prompt", usage: { inputTokens: 100, outputTokens: 10, totalCostUsd: 0.5 } },
    updated("pi", { inputTokens: 130, outputTokens: 15, totalCostUsd: 0.6 }),
    updated("pi", { inputTokens: 160, outputTokens: 25, totalCostUsd: 0.8 }),
  ]);
  expect(usage).toMatchObject({ inputTokens: 60, outputTokens: 15 });
  expect(usage?.costUsd).toBeCloseTo(0.3);
});

test("ignores context-window updates and a zero cost", () => {
  expect(fold([updated("claude", {})])).toBeNull();
  const usage = fold([ended("claude", { inputTokens: 3, outputTokens: 2, totalCostUsd: 0 })]);
  expect(usage?.costUsd).toBeNull();
});

test("keeps the turn that finished the execution and ignores later ones", () => {
  const turn = ended("claude", { inputTokens: 3, outputTokens: 2, totalCostUsd: 0.1 });
  const usage = meterUsage(null, turn, true);
  expect(usage).toMatchObject({ inputTokens: 3, costUsd: 0.1 });
  expect(meterUsage(usage, { kind: "turn_started" }, true)).toBe(usage);
  expect(meterUsage(usage, turn, true)).toBe(usage);
});

test("keeps counting a later turn while the execution is still running", () => {
  const usage = fold([
    ended("claude", { inputTokens: 3, outputTokens: 2 }),
    { kind: "turn_started" },
  ]);
  const last = meterUsage(usage, ended("claude", { inputTokens: 4, outputTokens: 1 }), true);
  expect(last).toMatchObject({ inputTokens: 7, outputTokens: 3 });
});
