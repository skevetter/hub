import type { DiscordMessageEmbed } from "./events.js";

/**
 * Script steps reject event JSON over 100000 bytes. The context may use this much of it, which
 * leaves room for the trigger message and the rest of the event.
 */
export const DISCORD_CONTEXT_JSON_BYTES = 60_000;

const EMBEDS_KEY_BYTES = Buffer.byteLength(',"embeds":');

interface EmbedCarrier {
  embeds?: DiscordMessageEmbed[];
}

export interface EmbedContext {
  discord: {
    referenced_message: EmbedCarrier | null;
    thread: { messages: EmbedCarrier[] } | null;
  };
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** The referenced message first, then thread messages newest first. */
function prioritizedMessages(context: EmbedContext): EmbedCarrier[] {
  const { referenced_message: referenced, thread } = context.discord;
  const threadMessages = thread === null ? [] : thread.messages;
  const ordered = [...(referenced === null ? [] : [referenced]), ...threadMessages.toReversed()];
  return [...new Set(ordered)];
}

function copiesInContext(context: EmbedContext, message: EmbedCarrier): number {
  const { referenced_message: referenced, thread } = context.discord;
  const inThread = thread === null ? 0 : thread.messages.filter((item) => item === message).length;
  return inThread + (referenced === message ? 1 : 0);
}

function longestFittingPrefix(
  embeds: readonly DiscordMessageEmbed[],
  limit: { bytes: number; copies: number },
): DiscordMessageEmbed[] {
  for (let count = embeds.length; count > 0; count -= 1) {
    const prefix = embeds.slice(0, count);
    if (limit.copies * (EMBEDS_KEY_BYTES + jsonBytes(prefix)) <= limit.bytes) return prefix;
  }
  return [];
}

/**
 * Keeps embeds only while the whole context JSON stays within the byte budget. Existing message
 * content and attachments are never trimmed. The newest messages keep their embeds first.
 */
export function limitContextEmbeds(context: EmbedContext): void {
  const messages = prioritizedMessages(context);
  const original = new Map(messages.map((message) => [message, message.embeds ?? []]));
  for (const message of messages) delete message.embeds;
  let remaining = DISCORD_CONTEXT_JSON_BYTES - jsonBytes(context);
  for (const message of messages) {
    const copies = copiesInContext(context, message);
    const kept = longestFittingPrefix(original.get(message) ?? [], { bytes: remaining, copies });
    if (kept.length === 0) continue;
    message.embeds = kept;
    remaining -= copies * (EMBEDS_KEY_BYTES + jsonBytes(kept));
  }
}
