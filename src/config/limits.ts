import { z } from "zod";

const usd = z.number().min(0.1, "must be from 0.10 to 1000").max(1000, "must be from 0.10 to 1000");
const whole = (min: number, max: number) => {
  const message = `must be a whole number from ${String(min)} to ${String(max)}`;
  return z.number().int(message).min(min, message).max(max, message);
};

export const LIMIT_KEYS = [
  "daily_cost_usd",
  "daily_runs",
  "run_cost_usd",
  "consecutive_failures",
] as const;

export type LimitKey = (typeof LIMIT_KEYS)[number];

export const LIMIT_BOUNDS: Record<LimitKey, { min: number; max: number; whole: boolean }> = {
  daily_cost_usd: { min: 0.1, max: 1000, whole: false },
  daily_runs: { min: 1, max: 10_000, whole: true },
  run_cost_usd: { min: 0.1, max: 1000, whole: false },
  consecutive_failures: { min: 2, max: 20, whole: true },
};

const dailyRuns = whole(LIMIT_BOUNDS.daily_runs.min, LIMIT_BOUNDS.daily_runs.max);
const failures = whole(
  LIMIT_BOUNDS.consecutive_failures.min,
  LIMIT_BOUNDS.consecutive_failures.max,
);

/** How a trigger document asks Hub to stop a trigger that overspends or keeps failing. */
export const LimitsSchema = z
  .object({
    daily_cost_usd: usd.optional(),
    daily_runs: dailyRuns.optional(),
    run_cost_usd: usd.optional(),
    consecutive_failures: failures.optional(),
  })
  .strict()
  .refine((limits) => Object.values(limits).some((value) => value !== undefined), {
    message: "set at least one limit, or remove limits",
  });

export type AuthoredLimits = z.infer<typeof LimitsSchema>;

/** A trigger with several events compiles to one trigger each, and they share their limits. */
export const CompiledLimitsSchema = z
  .object({
    /** The trigger as its author named it. A pause is held under this name. */
    scope: z.string().min(1),
    /** The names its runs are recorded under. */
    runNames: z.array(z.string().min(1)).min(1),
    dailyCostUsd: usd.optional(),
    dailyRuns: dailyRuns.optional(),
    runCostUsd: usd.optional(),
    consecutiveFailures: failures.optional(),
  })
  .strict();

export type CompiledLimits = z.infer<typeof CompiledLimitsSchema>;

const LimitedTriggersSchema = z.object({
  triggers: z.array(z.object({ name: z.string(), limits: CompiledLimitsSchema.optional() })),
});

/**
 * One trigger's limits, read from a stored configuration without reading the rest of it, so that a
 * configuration with no limits needs nothing else of it to be readable.
 */
export function storedLimits(configuration: unknown, trigger: string): CompiledLimits | undefined {
  const stored = LimitedTriggersSchema.safeParse(configuration);
  return stored.success
    ? stored.data.triggers.find((candidate) => candidate.name === trigger)?.limits
    : undefined;
}

export function compiledLimits(
  authored: AuthoredLimits,
  { scope, runNames }: { scope: string; runNames: string[] },
): CompiledLimits {
  const { daily_cost_usd, daily_runs, run_cost_usd, consecutive_failures } = authored;
  return {
    scope,
    runNames,
    ...(daily_cost_usd === undefined ? {} : { dailyCostUsd: daily_cost_usd }),
    ...(daily_runs === undefined ? {} : { dailyRuns: daily_runs }),
    ...(run_cost_usd === undefined ? {} : { runCostUsd: run_cost_usd }),
    ...(consecutive_failures === undefined ? {} : { consecutiveFailures: consecutive_failures }),
  };
}

export function authoredLimits(limits: CompiledLimits): AuthoredLimits {
  const { dailyCostUsd, dailyRuns: runs, runCostUsd, consecutiveFailures } = limits;
  return {
    ...(dailyCostUsd === undefined ? {} : { daily_cost_usd: dailyCostUsd }),
    ...(runs === undefined ? {} : { daily_runs: runs }),
    ...(runCostUsd === undefined ? {} : { run_cost_usd: runCostUsd }),
    ...(consecutiveFailures === undefined ? {} : { consecutive_failures: consecutiveFailures }),
  };
}

/** A dollar limit as a person writes it: `$10`, `$0.50`. */
export function dollars(value: number): string {
  return Number.isInteger(value) ? `$${String(value)}` : `$${value.toFixed(2)}`;
}
