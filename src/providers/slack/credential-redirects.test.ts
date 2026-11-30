import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, it } from "vitest";
import {
  fetchVia,
  respondOk,
  respondRedirect,
  startLocalServer,
  type LocalServer,
} from "../../test-utils/local-server.js";
import { startSlackSocketFixture } from "../../test-utils/slack-socket-fixture.js";
import { ProviderVerificationError } from "../../provider-applications/index.js";
import { createSlackConnectionClient, SLACK_REQUIRED_BOT_SCOPES } from "./client.js";
import { createSlackSocketInstallationVerifier } from "./installation.js";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function start(handler: Parameters<typeof startLocalServer>[0]): Promise<LocalServer> {
  const server = await startLocalServer(handler);
  closers.push(() => server.close());
  return server;
}

async function connectionClientBehindRedirect(status: number) {
  const trap = await start(respondOk);
  const slack = await start(respondRedirect(`${trap.url}/stolen`, status));
  const client = createSlackConnectionClient({
    appId: "A123",
    clientId: "client-id",
    clientSecret: "client-secret-canary",
    publicBaseUrl: "https://hub.example.test",
    fetch: fetchVia(slack.url),
  });
  return { client, slack, trap };
}

const installation = {
  appId: "A123",
  teamId: "T1",
  teamName: "Acme",
  botUserId: "U1",
  botAccessToken: "xoxb-secret",
  scopes: [...SLACK_REQUIRED_BOT_SCOPES],
};

describe("Slack OAuth and bot token calls", () => {
  it.each([307, 308, 302])(
    "does not resend the client secret after a %s from the code exchange",
    async (status) => {
      const { client, slack, trap } = await connectionClientBehindRedirect(status);

      await assert.rejects(client.exchangeCode("code-1"), /fetch failed/u);

      assert.match(slack.requests[0]?.body ?? "", /client_secret=client-secret-canary/u);
      assert.equal(trap.requests.length, 0);
    },
  );

  it("does not follow a redirect from auth.test", async () => {
    const { client, slack, trap } = await connectionClientBehindRedirect(302);

    await assert.rejects(client.verifyInstallation(installation), /fetch failed/u);

    assert.equal(slack.requests.length, 1);
    assert.equal(trap.requests.length, 0);
  });

  it("does not follow a redirect from auth.revoke", async () => {
    const { client, slack, trap } = await connectionClientBehindRedirect(302);

    await assert.rejects(client.revoke("xoxb-secret"), /fetch failed/u);

    assert.equal(slack.requests.length, 1);
    assert.equal(trap.requests.length, 0);
  });
});

describe("Slack Socket setup verification redirects", () => {
  it.each(["/api/auth.test", "/api/bots.info"])(
    "does not follow a redirect from %s",
    async (redirectedPath) => {
      const fixture = await startSlackSocketFixture();
      closers.push(() => fixture.close());
      const trap = await start(respondOk);
      const front = await start(
        redirectOnePathProxyRest({
          redirectedPath,
          location: `${trap.url}/stolen`,
          fixtureApiBaseUrl: fixture.apiBaseUrl,
        }),
      );
      const verifier = createSlackSocketInstallationVerifier({
        apiBaseUrl: `${front.url}/api`,
        timeoutMs: 1_000,
      });

      await assert.rejects(
        verifier.verify("xapp-secret", "xoxb-secret"),
        (error: unknown) =>
          error instanceof ProviderVerificationError && error.reason === "network",
      );

      assert.equal(trap.requests.length, 0);
    },
  );
});

function redirectOnePathProxyRest(options: {
  redirectedPath: string;
  location: string;
  fixtureApiBaseUrl: string;
}): (request: IncomingMessage, response: ServerResponse) => void {
  const redirect = respondRedirect(options.location);
  return (request, response) => {
    if (request.url?.startsWith(options.redirectedPath) === true) {
      redirect(request, response);
      return;
    }
    proxyToFixture(options.fixtureApiBaseUrl, request, response).catch(() => response.destroy());
  };
}

async function proxyToFixture(
  fixtureApiBaseUrl: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const target = new URL(request.url ?? "/", fixtureApiBaseUrl);
  const upstream = await fetch(target, {
    method: request.method ?? "GET",
    headers: { authorization: request.headers.authorization ?? "" },
  });
  const scopes = upstream.headers.get("x-oauth-scopes");
  response.writeHead(upstream.status, {
    "content-type": "application/json",
    ...(scopes === null ? {} : { "x-oauth-scopes": scopes }),
  });
  response.end(await upstream.text());
}
