import type {
  CompiledTriggerConfig as CompiledTrigger,
  TriggerFilter,
} from "../../config/index.js";
import type { NormalizedSlackMentionEvent } from "./events.js";
import { connectionMiss, either, firstMiss, senderMiss } from "../filter-miss.js";

type MatchedTriggerDefinition = Pick<CompiledTrigger, "name" | "on" | "filters">;

export interface MatchedSlackTrigger {
  event: NormalizedSlackMentionEvent;
  trigger: MatchedTriggerDefinition;
}

export function matchSlackTriggers(
  config: {
    triggers: readonly MatchedTriggerDefinition[];
    unfiltered?: true | undefined;
    onFiltered?: ((reason: string) => void) | undefined;
  },
  event: NormalizedSlackMentionEvent,
  botUserId: string,
  connectionId?: string | null,
): MatchedSlackTrigger[] {
  if (event.author.id === botUserId) return [];
  return config.triggers.flatMap((trigger) => {
    if (trigger.on !== "slack.mention") return [];
    if (config.unfiltered !== true) {
      const miss = filterMiss(event, trigger.filters, botUserId, connectionId);
      if (miss !== undefined) {
        config.onFiltered?.(miss);
        return [];
      }
    }
    return [{ event, trigger }];
  });
}

function filterMiss(
  event: NormalizedSlackMentionEvent,
  filters: TriggerFilter | undefined,
  botUserId: string,
  connectionId?: string | null,
): string | undefined {
  if (filters === undefined) return "This trigger allows no user";
  const { id, username } = event.author;
  return firstMiss([
    () =>
      event.content.includes(`<@${botUserId}>`) ? undefined : "Message does not mention the bot",
    () => senderMiss(filters.from_users, [id, username], username ?? id),
    () => connectionMiss(filters.connectionId, connectionId),
    () => locationMiss(event, filters),
    () => patternMiss(event, filters, botUserId),
  ]);
}

function locationMiss(
  event: NormalizedSlackMentionEvent,
  filters: TriggerFilter,
): string | undefined {
  const workspace = readString(filters, "workspace");
  if (workspace !== undefined && workspace !== event.teamId)
    return `Workspace is ${event.teamId}; this trigger watches ${workspace}`;
  const channels = readStrings(filters, "channels");
  return channels === undefined || channels.includes(event.channelId)
    ? undefined
    : `Channel is ${event.channelId}; this trigger watches ${either(channels)}`;
}

function patternMiss(
  event: NormalizedSlackMentionEvent,
  filters: TriggerFilter,
  botUserId: string,
): string | undefined {
  const pattern = readPatternMarker(filters);
  if (pattern === undefined || pattern.length === 0) return undefined;
  const body = readSlackPromptBody(event, botUserId);
  const nextCharacter = body.at(pattern.length);
  return body.startsWith(pattern) && (nextCharacter === undefined || /\s/u.test(nextCharacter))
    ? undefined
    : `Message does not start with ${pattern}`;
}

export function readSlackPromptBody(event: NormalizedSlackMentionEvent, botUserId: string): string {
  const mention = `<@${botUserId}>`;
  const index = event.content.indexOf(mention);
  return index < 0 ? event.content : event.content.slice(index + mention.length).trimStart();
}

export function readSlackInvocationParserMessage(
  event: NormalizedSlackMentionEvent,
  botUserId: string,
  filters: TriggerFilter | undefined,
): string {
  const body = readSlackPromptBody(event, botUserId);
  const marker = filters === undefined ? undefined : readPatternMarker(filters);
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

function readPatternMarker(filters: TriggerFilter): string | undefined {
  return readString(filters, "pattern") ?? readString(filters, "contains");
}

function readString(
  filters: TriggerFilter,
  key: "workspace" | "pattern" | "contains",
): string | undefined {
  const value = filters[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readStrings(filters: TriggerFilter, key: "channels"): string[] | undefined {
  const value = filters[key];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : undefined;
}
