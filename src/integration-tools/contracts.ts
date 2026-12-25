import { z } from "zod";
import type { OutputToolSchema } from "../execution-capabilities/outputs.js";
import {
  discordId,
  slackChannelId,
  type IntegrationAction,
  type IntegrationProvider,
} from "./grants.js";

export const slackThreadTs = z.string().regex(/^[0-9]+\.[0-9]{6}$/u);
const limit = z.number().int().min(1).max(100).optional();
const target = z
  .string()
  .min(1)
  .max(200)
  .describe(
    "Discord channel or thread ID, or a discord.com/channels URL including an optional message ID.",
  );

export const slackRead = z.strictObject({
  channel: slackChannelId,
  thread_ts: slackThreadTs.optional(),
  limit,
  cursor: z.string().max(300).optional(),
});
export const slackPost = z.strictObject({
  channel: slackChannelId,
  thread_ts: slackThreadTs.optional(),
  content: z.string().min(1).max(40000),
});
export const discordRead = z.strictObject({
  target,
  message: discordId
    .optional()
    .describe("Message ID within target. Optional when the URL already identifies a message."),
  limit,
  before: discordId
    .optional()
    .describe("Use nextBefore from a previous page to read older messages."),
});
export const discordLatest = z.strictObject({
  channel: discordId.optional().describe("Restrict the scan to one granted channel or forum."),
  limit,
});
export const discordPost = z.strictObject({
  target,
  message: discordId
    .optional()
    .describe("Message ID within target. Optional when the URL already identifies a message."),
  content: z.string().min(1).max(2000),
  threadName: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe("Name for a contextual thread created on a text or announcement channel message."),
});

function isObjectSchema(schema: object): schema is OutputToolSchema {
  return "type" in schema && schema.type === "object";
}

function tool(
  { provider, action }: { provider: IntegrationProvider; action: IntegrationAction },
  { name, description, schema }: { name: string; description: string; schema: z.ZodObject },
) {
  const inputSchema: object = z.toJSONSchema(schema);
  if (!isObjectSchema(inputSchema)) throw new Error(`${name} must take an object`);
  return { provider, action, schema, definition: { name, description, inputSchema } };
}

const slackReads = { provider: "slack", action: "read" } as const;
const discordReads = { provider: "discord", action: "read" } as const;
const empty = z.strictObject({});
export const integrationTools = [
  tool(slackReads, {
    name: "slack_list_channels",
    description: "List the Slack channel IDs granted to this execution.",
    schema: empty,
  }),
  tool(slackReads, {
    name: "slack_read",
    description: "Read a Slack channel or thread. Use nextCursor to read the next page.",
    schema: slackRead,
  }),
  tool(
    { provider: "slack", action: "post" },
    {
      name: "slack_post",
      description: "Send a Slack message to the channel, or reply to its thread_ts.",
      schema: slackPost,
    },
  ),
  tool(discordReads, {
    name: "discord_list_channels",
    description: "List the granted Discord channels and forums.",
    schema: empty,
  }),
  tool(discordReads, {
    name: "discord_read",
    description:
      "Read a Discord channel, forum, thread or exact message with its thread. For more history, call again with nextBefore.",
    schema: discordRead,
  }),
  tool(discordReads, {
    name: "discord_latest",
    description:
      "Scan recent messages from granted Discord channels and forums, including active and recently archived threads. scannedChannels identifies channels that were fully scanned and unavailableChannels identifies channels the bot cannot access. timedOut indicates an incomplete scan.",
    schema: discordLatest,
  }),
  tool(
    { provider: "discord", action: "post" },
    {
      name: "discord_post",
      description:
        "Send a Discord message, reply to a message in a thread, or open or reuse a contextual thread on a channel message.",
      schema: discordPost,
    },
  ),
];
