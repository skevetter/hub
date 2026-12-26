import { z } from "zod";

export const CONCURRENCY_MODES = ["queue", "cancel_running", "skip"] as const;
export type ConcurrencyMode = (typeof CONCURRENCY_MODES)[number];

export const MAX_CONCURRENCY_LIMIT = 20;
export const MAX_CONCURRENCY_GROUP_LENGTH = 200;

/** How a trigger document asks for a limit on how many of its runs go at once. */
export const ConcurrencySchema = z
  .object({
    limit: z
      .number()
      .int("must be a whole number from 1 to 20")
      .min(1, "must be a whole number from 1 to 20")
      .max(MAX_CONCURRENCY_LIMIT, "must be a whole number from 1 to 20"),
    group: z.string().min(1).optional(),
    when_full: z.enum(CONCURRENCY_MODES).optional(),
  })
  .strict();

export type AuthoredConcurrency = z.infer<typeof ConcurrencySchema>;

export const CompiledConcurrencySchema = z
  .object({
    /** The trigger as its author named it, so all of its events share one limit. */
    scope: z.string().min(1),
    limit: z.number().int().min(1).max(MAX_CONCURRENCY_LIMIT),
    group: z.string().min(1).optional(),
    whenFull: z.enum(CONCURRENCY_MODES),
  })
  .strict();

export type CompiledConcurrency = z.infer<typeof CompiledConcurrencySchema>;
