import type { DiscordMessageEmbed } from "./events.js";

/** Discord allows at most 10 embeds and 6000 characters of text per message. */
export const DISCORD_EMBED_MAX_EMBEDS = 10;
export const DISCORD_EMBED_MAX_FIELDS = 25;
export const DISCORD_EMBED_TEXT_LIMIT = 6000;

export interface DiscordEmbedSource {
  title: string | null;
  description: string | null;
  url: string | null;
  author: { name: string } | null;
  fields: readonly { name: string; value: string }[];
  footer: { text: string } | null;
}

type Take = (text: string | null) => string | undefined;

/** A cut that lands between the halves of a surrogate pair would leave a lone surrogate. */
function trimToWholeCharacters(kept: string, fullLength: number): string {
  const last = kept.charCodeAt(kept.length - 1);
  const splitsPair = kept.length < fullLength && last >= 0xd800 && last <= 0xdbff;
  return splitsPair ? kept.slice(0, -1) : kept;
}

/** Hands out text until the shared budget is spent, so one message cannot grow the context. */
function createTextBudget(limit: number): Take {
  let remaining = limit;
  return (text) => {
    if (text === null || text.length === 0 || remaining === 0) return undefined;
    const kept = trimToWholeCharacters(text.slice(0, remaining), text.length);
    remaining -= kept.length;
    return kept.length === 0 ? undefined : kept;
  };
}

function normalizeFields(source: DiscordEmbedSource, take: Take): DiscordMessageEmbed["fields"] {
  return source.fields.slice(0, DISCORD_EMBED_MAX_FIELDS).flatMap((field) => {
    const name = take(field.name);
    const value = take(field.value);
    return name === undefined && value === undefined
      ? []
      : [{ name: name ?? "", value: value ?? "" }];
  });
}

type EmbedText = Omit<DiscordMessageEmbed, "fields">;

function presentText(
  entries: readonly (readonly [keyof EmbedText, string | undefined])[],
): EmbedText {
  const text: EmbedText = {};
  for (const [key, value] of entries) {
    if (value !== undefined) text[key] = value;
  }
  return text;
}

function normalizeEmbed(source: DiscordEmbedSource, take: Take): DiscordMessageEmbed | undefined {
  const head = presentText([
    ["title", take(source.title)],
    ["description", take(source.description)],
    ["url", take(source.url)],
    ["author", take(source.author?.name ?? null)],
  ]);
  const fields = normalizeFields(source, take);
  const footer = presentText([["footer", take(source.footer?.text ?? null)]]);
  const hasText = fields.length > 0 || Object.keys(head).length + Object.keys(footer).length > 0;
  return hasText ? { ...head, fields, ...footer } : undefined;
}

/** Readable text of a message's embeds. Media and styling are left out. */
export function normalizeDiscordEmbeds(
  embeds: readonly DiscordEmbedSource[],
): DiscordMessageEmbed[] {
  const take = createTextBudget(DISCORD_EMBED_TEXT_LIMIT);
  return embeds
    .slice(0, DISCORD_EMBED_MAX_EMBEDS)
    .flatMap((source) => normalizeEmbed(source, take) ?? []);
}
