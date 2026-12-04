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

  it("says what each availability reason means and keeps manual entry open", () => {
    assert.equal(choiceStatus("loading"), "Loading Slack choices...");
    assert.equal(choiceStatus("error"), "Couldn't load Slack choices. Enter IDs manually.");
    assert.equal(
      choiceStatus({ ...available, availability: "missing_scope" }),
      "Slack hasn't granted access to list channels. Add channel is off. Paste the channel ID, or update the Slack connection's permissions.",
    );
    assert.equal(
      choiceStatus({ ...available, availability: "rate_limited" }),
      "Slack is rate limited. Enter channel IDs manually.",
    );
    assert.equal(
      choiceStatus({ ...available, availability: "unauthorized" }),
      "Slack rejected this connection. Enter channel IDs manually.",
    );
    assert.equal(
      choiceStatus({ ...available, availability: "unavailable" }),
      "Slack choices are unavailable. Enter channel IDs manually.",
    );
  });

  it("puts the partial notice before the reason", () => {
    assert.equal(
      choiceStatus({ ...available, availability: "rate_limited", partial: true }),
      "Showing part of this workspace. Paste a channel ID if you don't see it. Slack is rate limited. Enter channel IDs manually.",
    );
  });

  it("says when Add channel is off because no channel could be listed", () => {
    assert.equal(choiceStatus(available), "No channels found. Enter IDs manually.");
    assert.equal(
      choiceStatus({ ...available, publicChannels: false, privateChannels: false }),
      "Public and private channels cannot be listed, so Add channel is off. Enter IDs manually.",
    );
    assert.equal(
      choiceStatus({ ...available, publicChannels: false }),
      "Public channels cannot be listed and no private channels were found, so Add channel is off. Enter IDs manually.",
    );
    assert.equal(
      choiceStatus({ ...available, privateChannels: false, partial: true }),
      "Showing part of this workspace. Paste a channel ID if you don't see it. Private channels cannot be listed and no public channels were found, so Add channel is off. Enter IDs manually.",
    );
  });

  it("keeps Add channel on when one channel type is hidden but others were listed", () => {
    const channels = [{ id: "C1", name: "support" }];
    assert.equal(
      choiceStatus({ ...available, channels, publicChannels: false }),
      "Public channels cannot be listed. Enter IDs manually.",
    );
    assert.equal(choiceStatus({ ...available, channels }), "");
  });
});
