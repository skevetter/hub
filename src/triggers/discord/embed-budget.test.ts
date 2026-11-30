import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { limitContextEmbeds, type EmbedContext } from "./embed-budget.js";
import type { DiscordMessageEmbed } from "./events.js";

const BUDGET = 60_000;

function heavyEmbed(title?: string): DiscordMessageEmbed {
  return { ...(title === undefined ? {} : { title }), description: "x".repeat(5_000), fields: [] };
}

function message(id: string, embeds: DiscordMessageEmbed[], content = "content") {
  return { id, content, ...(embeds.length === 0 ? {} : { embeds }) };
}

function threadContext(
  messages: ReturnType<typeof message>[],
  referenced: ReturnType<typeof message> | null = null,
): EmbedContext & { discord: { thread: { messages: ReturnType<typeof message>[] } } } {
  return { discord: { referenced_message: referenced, thread: { messages } } };
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

describe("Discord context embed budget", () => {
  it("leaves a context that fits untouched", () => {
    const small: DiscordMessageEmbed = { title: "t", fields: [] };
    const context = threadContext([message("1", [small]), message("2", [small])]);
    const before = structuredClone(context);

    limitContextEmbeds(context);

    assert.deepEqual(context, before);
  });

  it("trims the oldest embeds first once the context JSON would pass the budget", () => {
    const messages = Array.from({ length: 25 }, (_, index) =>
      message(String(index), [heavyEmbed()]),
    );
    const context = threadContext(messages);

    limitContextEmbeds(context);

    assert.ok(bytes(context) <= BUDGET, `context is ${bytes(context)} bytes`);
    assert.notEqual(messages.at(-1)?.embeds, undefined);
    assert.equal(messages[0]?.embeds, undefined);
    assert.deepEqual(
      messages.map((item) => item.content),
      messages.map(() => "content"),
    );
    const kept = messages.filter((item) => item.embeds !== undefined).length;
    assert.ok(kept > 0 && kept < messages.length);
  });

  it("serves the referenced message before thread messages, counting a shared message twice", () => {
    const shared = message("shared", [heavyEmbed()]);
    const others = Array.from({ length: 24 }, (_, index) => message(String(index), [heavyEmbed()]));
    const context = threadContext([shared, ...others], shared);

    limitContextEmbeds(context);

    assert.notEqual(shared.embeds, undefined);
    assert.ok(bytes(context) <= BUDGET, `context is ${bytes(context)} bytes`);
  });

  it("drops every embed when the existing content already fills the budget", () => {
    const context = threadContext([
      message("1", [heavyEmbed()], "z".repeat(BUDGET + 1)),
      message("2", [heavyEmbed()]),
    ]);

    limitContextEmbeds(context);

    assert.deepEqual(
      context.discord.thread.messages.map((item) => item.embeds),
      [undefined, undefined],
    );
    assert.equal(context.discord.thread.messages[0]?.content.length, BUDGET + 1);
  });

  it("keeps a leading run of whole embeds when only part of a message fits", () => {
    const titled = (prefix: string) =>
      Array.from({ length: 5 }, (_, index) => heavyEmbed(`${prefix}-${index}`));
    const context = threadContext([
      message("1", titled("old")),
      message("2", titled("mid")),
      message("3", titled("new")),
    ]);

    limitContextEmbeds(context);

    const [oldest, middle, newest] = context.discord.thread.messages;
    const titles = (item: typeof oldest) => item?.embeds?.map((embed) => embed.title) ?? [];
    assert.ok(bytes(context) <= BUDGET);
    assert.deepEqual(titles(newest), ["new-0", "new-1", "new-2", "new-3", "new-4"]);
    assert.deepEqual(titles(middle), ["mid-0", "mid-1", "mid-2", "mid-3", "mid-4"]);
    assert.ok(titles(oldest).length > 0 && titles(oldest).length < 5);
    assert.deepEqual(
      titles(oldest),
      ["old-0", "old-1", "old-2", "old-3", "old-4"].slice(0, titles(oldest).length),
    );
  });
});
