import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { normalizeDiscordEmbeds, type DiscordEmbedSource } from "./embeds.js";
import type { DiscordMessageEmbed } from "./events.js";

function embed(overrides: Partial<DiscordEmbedSource> = {}): DiscordEmbedSource {
  return {
    title: null,
    description: null,
    url: null,
    author: null,
    fields: [],
    footer: null,
    ...overrides,
  };
}

function textLength(embeds: readonly DiscordMessageEmbed[]): number {
  return embeds.reduce(
    (total, item) =>
      total +
      [item.title, item.description, item.url, item.author, item.footer].reduce(
        (sum, text) => sum + (text?.length ?? 0),
        0,
      ) +
      item.fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0),
    0,
  );
}

describe("Discord embed context", () => {
  it("keeps the readable text of an embed", () => {
    assert.deepEqual(
      normalizeDiscordEmbeds([
        embed({
          title: "Deploy failed",
          description: "The production deploy exited with code 1",
          url: "https://ci.example.test/runs/42",
          author: { name: "CI" },
          fields: [{ name: "Branch", value: "main" }],
          footer: { text: "Run 42" },
        }),
      ]),
      [
        {
          title: "Deploy failed",
          description: "The production deploy exited with code 1",
          url: "https://ci.example.test/runs/42",
          author: "CI",
          fields: [{ name: "Branch", value: "main" }],
          footer: "Run 42",
        },
      ],
    );
  });

  it("drops an embed that has no text", () => {
    assert.deepEqual(normalizeDiscordEmbeds([embed(), embed({ title: "" })]), []);
    assert.deepEqual(normalizeDiscordEmbeds([embed(), embed({ footer: { text: "kept" } })]), [
      { fields: [], footer: "kept" },
    ]);
  });

  it("caps the text of all embeds on one message", () => {
    const oversize = "x".repeat(4_096);
    const embeds = normalizeDiscordEmbeds([
      embed({ description: oversize }),
      embed({ description: oversize }),
      embed({ description: oversize }),
    ]);

    assert.equal(textLength(embeds), 6000);
    assert.equal(embeds[0]?.description?.length, 4_096);
    assert.equal(embeds[1]?.description?.length, 6000 - 4_096);
    assert.equal(embeds.length, 2);
  });

  it("caps one oversize field far beyond what Discord allows", () => {
    const embeds = normalizeDiscordEmbeds([
      embed({ description: "y".repeat(1_000_000), footer: { text: "after the cap" } }),
    ]);

    assert.equal(textLength(embeds), 6000);
    assert.equal(embeds[0]?.footer, undefined);
  });

  it("lets a field that straddles the cap win over the footer", () => {
    const embeds = normalizeDiscordEmbeds([
      embed({
        description: "d".repeat(5_990),
        fields: [{ name: "name", value: "v".repeat(100) }],
        footer: { text: "tail" },
      }),
    ]);

    assert.deepEqual(embeds[0]?.fields, [{ name: "name", value: "vvvvvv" }]);
    assert.equal(embeds[0]?.footer, undefined);
  });

  it("does not cut a surrogate pair in half at the cap", () => {
    const embeds = normalizeDiscordEmbeds([
      embed({ description: `${"a".repeat(5_999)}\u{1F600}tail` }),
    ]);

    assert.equal(embeds[0]?.description, "a".repeat(5_999));
  });

  it("caps the number of embeds and of fields", () => {
    const many = Array.from({ length: 10 + 5 }, (_, index) => embed({ title: `embed-${index}` }));
    assert.equal(normalizeDiscordEmbeds(many).length, 10);

    const fields = Array.from({ length: 25 + 5 }, (_, index) => ({
      name: `n${index}`,
      value: "v",
    }));
    assert.equal(normalizeDiscordEmbeds([embed({ fields })])[0]?.fields.length, 25);
  });
});
