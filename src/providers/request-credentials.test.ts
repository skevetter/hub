import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { OrganizationConnectionUsage } from "../db/types.js";
import { discordRequestCredential } from "./discord/request-credential.js";

const usage = {
  github: [],
  slack: [],
  linear: [],
  discord: [
    {
      id: "connection-1",
      organizationId: "org-1",
      slug: "community",
      guildId: "100",
      guildName: "Acme",
      providerApplicationId: null,
    },
  ],
} satisfies OrganizationConnectionUsage;

/** Channel 1 is in the connected server and channel 2 is in another one the same bot serves. */
function credential() {
  return discordRequestCredential({
    database: { organizationConnectionUsage: async () => usage },
    botToken: "bot-token",
    fetch: async (input) => {
      assert.ok(typeof input === "string");
      const channel = input.split("/").at(-1);
      return Response.json({ guild_id: channel === "1" ? "100" : "200" });
    },
  });
}

const post = (path: string, body = '{"content":"hi"}') => ({
  method: "POST",
  url: new URL(`https://discord.com${path}`),
  body,
});

describe("a Discord connection on a request step", () => {
  it.each([
    "/api/v10/channels/1",
    "/api/v10/channels/1/messages",
    "/api/v10/channels/1/messages/9/threads",
    "/api/v10/guilds/100/channels",
  ])("reaches %s", async (path) => {
    const issued = await credential().issue("org-1", "community", post(path));
    assert.equal(issued.token, "bot-token");
  });

  it.each([
    "/api/v10/channels/2/messages",
    "/api/v10/guilds/200/channels",
    "/api/v10/guilds/100/members",
    "/api/v10/users/@me/channels",
    "/api/v10/channels/1/messages/9/crosspost",
    "/api/v10/channels/1/webhooks",
    "/api/v10/channels/1/messages/%2F..%2F..%2F2",
  ])("refuses %s", async (path) => {
    await assert.rejects(credential().issue("org-1", "community", post(path)));
  });

  it.each([
    ["a forward", '{"message_reference":{"type":1,"channel_id":"2","message_id":"5"}}'],
    ["a form body", "content=hi"],
  ])("refuses %s", async (_name, body) => {
    await assert.rejects(
      credential().issue("org-1", "community", post("/api/v10/channels/1/messages", body)),
    );
  });

  it("sends the body as it read it, so a repeated key cannot say something else", async () => {
    const issued = await credential().issue(
      "org-1",
      "community",
      post("/api/v10/channels/1/messages", '{"content":"first","content":"last"}'),
    );
    assert.equal(issued.jsonBody, '{"content":"last"}');
  });
});
