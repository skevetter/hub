import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { limitContextEmbeds, type EmbedContext } from "./embed-budget.js";
import type { DiscordMessageEmbed } from "./events.js";

const BUDGET = 60_000;

function heavyEmbed(): DiscordMessageEmbed {
  return { description: "x".repeat(5_000), fields: [] };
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
    const context = threadContext([...others, shared], shared);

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

  it("keeps whole embeds only, trimming the later ones of a message first", () => {
    const first: DiscordMessageEmbed = { title: "first", fields: [] };
    const context = threadContext([
      message("1", [heavyEmbed(), heavyEmbed(), heavyEmbed(), heavyEmbed(), heavyEmbed()]),
      message("2", [first, heavyEmbed(), heavyEmbed(), heavyEmbed(), heavyEmbed(), heavyEmbed()]),
      message("3", [first, heavyEmbed(), heavyEmbed(), heavyEmbed(), heavyEmbed(), heavyEmbed()]),
    ]);

    limitContextEmbeds(context);

    assert.ok(bytes(context) <= BUDGET);
    for (const item of context.discord.thread.messages) {
      if (item.embeds === undefined) continue;
      assert.ok(item.embeds.length > 0);
    }
    assert.equal(context.discord.thread.messages[2]?.embeds?.[0]?.title, "first");
  });
});
