import { z } from "zod";

/** The bounds of `retry.max`, the attempts after the first. */
export const MAX_RETRY_ATTEMPTS = 5;
export const MIN_RETRY_DELAY_MS = 5_000;
export const MAX_RETRY_DELAY_MS = 60 * 60 * 1_000;
export const DEFAULT_RETRY_DELAY = "30s";

export const RETRY_CONDITIONS = ["transient", "any"] as const;
export type RetryCondition = (typeof RETRY_CONDITIONS)[number];

/** `retry` as written, on an agent, script or request step. */
export const AuthoredRetrySchema = z
  .object({
    max: z.number().int().min(1).max(MAX_RETRY_ATTEMPTS),
    delay: z.string().min(1).optional(),
    on: z.enum(RETRY_CONDITIONS).optional(),
  })
  .strict();

export type AuthoredRetry = z.infer<typeof AuthoredRetrySchema>;

export interface CompiledRetry {
  max: number;
  delayMs: number;
  on: RetryCondition;
}

export const CompiledRetrySchema = z
  .object({
    max: z.number().int().min(1).max(MAX_RETRY_ATTEMPTS),
    delayMs: z.number().int().min(MIN_RETRY_DELAY_MS).max(MAX_RETRY_DELAY_MS),
    on: z.enum(RETRY_CONDITIONS),
  })
  .strict();

/** The wait before the attempt after `failedAttempt`: it doubles each time, up to an hour. */
export function retryDelayMs(retry: Pick<CompiledRetry, "delayMs">, failedAttempt: number): number {
  return Math.min(retry.delayMs * 2 ** (failedAttempt - 1), MAX_RETRY_DELAY_MS);
}
