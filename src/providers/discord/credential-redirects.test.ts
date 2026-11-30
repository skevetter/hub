import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { respondByPath, respondJson } from "../../test-utils/local-routes.js";
import {
  fetchVia,
  respondOk,
  respondRedirect,
  startLocalServer,
  type LocalHandler,
  type LocalServer,
} from "../../test-utils/local-server.js";
import { createDiscordConnectionClient } from "./client.js";

const servers: LocalServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function clientWithRoutes(routes: (redirect: LocalHandler) => Record<string, LocalHandler>) {
  const trap = await startLocalServer(respondOk);
  const discord = await startLocalServer(
    respondByPath(routes(respondRedirect(`${trap.url}/stolen`, 307))),
  );
  servers.push(trap, discord);
  const client = createDiscordConnectionClient({
    publicBaseUrl: "https://hub.example.test",
    clientId: "200",
    clientSecret: "client-secret-canary",
    botToken: "bot-token-canary",
    fetch: fetchVia(discord.url),
  });
  return { client, discord, trap };
}

const grant = respondJson({ access_token: "oauth-token", guild: { id: "100", name: "Acme" } });

describe("Discord connection client redirects", () => {
  it("does not resend the client secret after a redirect from the token exchange", async () => {
    const { client, discord, trap } = await clientWithRoutes((redirect) => ({
      "/api/v10/oauth2/token": redirect,
    }));

    await assert.rejects(client.verifyGuild("code-1"), /fetch failed/u);

    assert.match(discord.requests[0]?.body ?? "", /client_secret=client-secret-canary/u);
    assert.equal(trap.requests.length, 0);
  });

  it("does not follow a redirect from the bot membership check", async () => {
    const { client, trap } = await clientWithRoutes((redirect) => ({
      "/api/v10/oauth2/token": grant,
      "/api/v10/guilds/100": redirect,
    }));

    await assert.rejects(client.verifyGuild("code-1"), /fetch failed/u);

    assert.equal(trap.requests.length, 0);
  });

  it("does not follow a redirect when leaving a guild", async () => {
    const { client, trap } = await clientWithRoutes((redirect) => ({
      "/api/v10/users/@me/guilds/100": redirect,
    }));

    await assert.rejects(client.leaveGuild("100"), /fetch failed/u);

    assert.equal(trap.requests.length, 0);
  });
});
