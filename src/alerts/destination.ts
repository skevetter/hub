import { z } from "zod";

const channelId = z.string().trim().min(1).max(64);

/** Where alerts go. A webhook URL is often a secret, so only people who manage resources see it. */
export const alertDestinationSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("slack"),
    connectionId: z.uuid(),
    channelId: channelId.regex(/^[A-Z0-9]+$/u, "Use the Slack channel ID, such as C0123456789."),
  }),
  z.object({
    type: z.literal("discord"),
    connectionId: z.uuid(),
    channelId: channelId.regex(/^[0-9]{1,20}$/u, "Use the numeric Discord channel ID."),
  }),
  z.object({
    type: z.literal("webhook"),
    url: z
      .url()
      .max(2000)
      .refine((value) => value.startsWith("https://"), "Use an https address."),
  }),
]);

export type AlertDestination = z.infer<typeof alertDestinationSchema>;
export type ChannelDestination = Extract<AlertDestination, { type: "slack" | "discord" }>;

/** A trigger follows the organization setting, sends nothing, or sends somewhere else. */
export const triggerAlertSettingSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("inherit") }),
  z.object({ mode: z.literal("off") }),
  z.object({ mode: z.literal("custom"), destination: alertDestinationSchema }),
]);

export type TriggerAlertSetting = z.infer<typeof triggerAlertSettingSchema>;
