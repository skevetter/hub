export interface WebhookOptions {
  readonly maxBytes: number;
  readonly ratePerMinute: number;
  readonly burst: number;
  readonly maxActiveRuns: number;
}

export const DEFAULT_WEBHOOK_OPTIONS: WebhookOptions = Object.freeze({
  maxBytes: 262_144,
  ratePerMinute: 120,
  burst: 30,
  maxActiveRuns: 25,
});

interface IntegerSetting {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly fallback: number;
}

export function readWebhookOptions(
  env: Readonly<Record<string, string | undefined>>,
): WebhookOptions {
  return {
    maxBytes: readInteger(env, {
      name: "PASEO_HUB_WEBHOOK_MAX_BYTES",
      min: 1_024,
      max: 1_048_576,
      fallback: DEFAULT_WEBHOOK_OPTIONS.maxBytes,
    }),
    ratePerMinute: readInteger(env, {
      name: "PASEO_HUB_WEBHOOK_RATE_PER_MINUTE",
      min: 1,
      max: 6_000,
      fallback: DEFAULT_WEBHOOK_OPTIONS.ratePerMinute,
    }),
    burst: readInteger(env, {
      name: "PASEO_HUB_WEBHOOK_BURST",
      min: 1,
      max: 1_000,
      fallback: DEFAULT_WEBHOOK_OPTIONS.burst,
    }),
    maxActiveRuns: readInteger(env, {
      name: "PASEO_HUB_WEBHOOK_MAX_ACTIVE_RUNS",
      min: 1,
      max: 1_000,
      fallback: DEFAULT_WEBHOOK_OPTIONS.maxActiveRuns,
    }),
  };
}

function readInteger(
  env: Readonly<Record<string, string | undefined>>,
  { name, min, max, fallback }: IntegerSetting,
): number {
  const raw = env[name]?.trim();
  if (raw === undefined) return fallback;
  const value = /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}, got "${raw}".`);
  }
  return value;
}
