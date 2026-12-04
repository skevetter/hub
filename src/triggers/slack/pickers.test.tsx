import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { appendChannel, channelPickerOptions, choiceStatus } from "./pickers.js";
import type { SlackPickerChoices } from "./picker-types.js";

const available: SlackPickerChoices = {
  workspace: { id: "T1", name: "Team" },
  channels: [],
  availability: "available",
  publicChannels: true,
  privateChannels: true,
  partial: false,
};

describe("Slack picker helpers", () => {
  it("matches a channel name while its stored value remains the ID", () => {
    const [option] = channelPickerOptions([{ id: "C123", name: "support" }]);
    assert.equal(option?.value, "C123");
    assert.ok(option?.keywords.includes("support"));
  });

  it("appends IDs without changing existing lines or adding duplicates", () => {
    assert.equal(appendChannel("", "C1"), "C1");
    assert.equal(appendChannel("C1\nC2", "C1"), "C1\nC2");
    assert.equal(appendChannel(" C1 \nC2", "C1"), "C1\nC2");
    assert.equal(appendChannel("C2\n\tC1  ", "C1"), "C2\nC1");
    assert.equal(appendChannel("C1\n", "C2"), "C1\nC2");
    assert.equal(appendChannel("C1", "C2"), "C1\nC2");
  });

  it("explains loading, errors, permissions, empty and partial results", () => {
    assert.match(choiceStatus("loading"), /Loading/);
    assert.match(choiceStatus("error"), /manually/);
    for (const availability of [
      "missing_scope",
      "rate_limited",
      "unauthorized",
      "unavailable",
    ] as const) {
      assert.notEqual(choiceStatus({ ...available, availability }), "");
    }
    assert.match(choiceStatus(available), /No channels/);
    assert.match(
      choiceStatus({ ...available, privateChannels: false, partial: true }),
      /part.*Private/,
    );
    assert.match(choiceStatus({ ...available, publicChannels: false }), /Public/);
  });
});
