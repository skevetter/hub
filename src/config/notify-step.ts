import { z } from "zod";

/** How long the sender may take. The step has no `max_runtime` of its own. */
export const NOTIFY_MAX_RUNTIME = "30s";
export const NOTIFY_MAX_RUNTIME_MS = 30_000;
export const MAX_NOTIFY_TEMPLATE_LENGTH = 4_000;

/** A trigger names no destination: the message goes where the trigger's alerts go. */
export const NotifySchema = z
  .object({
    message: z
      .string()
      .max(MAX_NOTIFY_TEMPLATE_LENGTH)
      .refine((message) => message.trim().length > 0, "message must not be blank"),
  })
  .strict();

export type Notify = z.infer<typeof NotifySchema>;
