import type {
  CompiledTriggerConfig as CompiledTrigger,
  TriggerFilter,
} from "../../config/index.js";
import type { NormalizedDiscordMessageEvent } from "./events.js";
import { connectionMiss, either, firstMiss, senderMiss } from "../filter-miss.js";

type MatchedTriggerDefinition = Pick<CompiledTrigger, "name" | "on" | "filters">;

export interface MatchedDiscordTrigger {
  event: NormalizedDiscordMessageEvent;
  trigger: MatchedTriggerDefinition;
}

export function matchDiscordTriggers(
  config: {
    triggers: readonly MatchedTriggerDefinition[];
    unfiltered?: true | undefined;
    onFiltered?: ((reason: string) => void) | undefined;
  },
  event: NormalizedDiscordMessageEvent,
  botClientId: string,
  connectionId?: string | null,
): MatchedDiscordTrigger[] {
  const expectedEventName = `discord.${event.type}`;
  const matches: MatchedDiscordTrigger[] = [];

  for (const trigger of config.triggers) {
    if (trigger.on !== expectedEventName) continue;
    if (config.unfiltered !== true) {
      const miss = filterMiss(event, trigger.filters, botClientId, connectionId);
      if (miss !== undefined) {
        config.onFiltered?.(miss);
        continue;
      }
    }

    matches.push({ event, trigger });
  }

  return matches;
}

function filterMiss(
  event: NormalizedDiscordMessageEvent,
  filter: TriggerFilter | undefined,
  botClientId: string,
  connectionId?: string | null,
): string | undefined {
  const pattern = filter === undefined ? undefined : readPatternFilter(filter);
  const mention = botMentionPatternMiss(event, botClientId, pattern);
  if (mention !== undefined) return mention;
  if (filter === undefined) return "This trigger allows no user";
  const { username, id } = event.author;
  return firstMiss([
    () => connectionMiss(filter.connectionId, connectionId),
    () => senderMiss(filter.from_users, [username, id], username),
    () => locationMiss(event, filter),
  ]);
}

function locationMiss(
  event: NormalizedDiscordMessageEvent,
  filter: TriggerFilter,
): string | undefined {
  const guild = readStringFilter(filter, "guild");
  if (guild !== undefined && guild !== event.guildId)
    return `Server is ${event.guildId ?? "none"}; this trigger watches ${guild}`;
  const channels = readStringArrayFilter(filter, "channels");
  return channels === undefined || matchesChannel(event, channels)
    ? undefined
    : `Channel is ${event.channelId}; this trigger watches ${either(channels)}`;
}

export function readDiscordPromptBody(
  event: NormalizedDiscordMessageEvent,
  botClientId: string,
): string {
  const mention = findBotMention(event, botClientId);
  return mention === undefined
    ? event.content
    : event.content.slice(mention.index + mention.token.length).trimStart();
}

export function readDiscordInvocationParserMessage(
  event: NormalizedDiscordMessageEvent,
  botClientId: string,
  filter: TriggerFilter | undefined,
): string {
  const body = readDiscordPromptBody(event, botClientId);
  const marker = filter === undefined ? undefined : readPatternFilter(filter);
  if (
    marker === undefined ||
    marker.length === 0 ||
    marker.includes("=") ||
    !body.startsWith(marker)
  )
    return body;
  const nextCharacter = body.at(marker.length);
  return nextCharacter === undefined || /\s/u.test(nextCharacter)
    ? body.slice(marker.length).trimStart()
    : body;
}

function botMentionPatternMiss(
  event: NormalizedDiscordMessageEvent,
  botClientId: string,
  pattern: string | undefined,
): string | undefined {
  if (
    !event.mentionedUserIds.includes(botClientId) &&
    (event.mentionedBotRoleIds ?? []).length === 0
  ) {
    return "Message does not mention the bot";
  }

  if (pattern === undefined || pattern.length === 0) return undefined;

  const afterMention = readDiscordPromptBody(event, botClientId);
  const nextCharacter = afterMention.at(pattern.length);
  return afterMention.startsWith(pattern) &&
    (nextCharacter === undefined || /\s/u.test(nextCharacter))
    ? undefined
    : `Message does not start with ${pattern}`;
}

function findBotMention(
  event: NormalizedDiscordMessageEvent,
  botClientId: string,
): { index: number; token: string } | undefined {
  const tokens = [
    ...(event.mentionedUserIds.includes(botClientId)
      ? [`<@${botClientId}>`, `<@!${botClientId}>`]
      : []),
    ...(event.mentionedBotRoleIds ?? []).map((roleId) => `<@&${roleId}>`),
  ];

  return tokens
    .map((token) => ({ index: event.content.indexOf(token), token }))
    .find((mention) => mention.index >= 0);
}

function readPatternFilter(filter: TriggerFilter): string | undefined {
  return readStringFilter(filter, "pattern") ?? readStringFilter(filter, "contains");
}

function matchesChannel(event: NormalizedDiscordMessageEvent, channels: string[]): boolean {
  if (channels.includes(event.channelId)) {
    return true;
  }

  return event.parentChannelId !== null && channels.includes(event.parentChannelId);
}

function readStringFilter(
  filter: TriggerFilter,
  key: "guild" | "pattern" | "contains",
): string | undefined {
  const value = filter[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readStringArrayFilter(filter: TriggerFilter, key: "channels"): string[] | undefined {
  const value = filter[key];

  if (!Array.isArray(value)) {
    return undefined;
  }

  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}
