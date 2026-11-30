import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, it } from "vitest";
import { createSlackBotClient, type SlackBotClient } from "./client.js";

interface Listener {
  server: Server;
  port: number;
  requests: IncomingMessage[];
}

const listeners: Listener[] = [];

afterEach(async () => {
  const open = listeners.splice(0);
  await Promise.all(
    open.map(
      (listener) =>
        new Promise<void>((resolve) => {
          listener.server.closeAllConnections();
          listener.server.close(() => resolve());
        }),
    ),
  );
});

async function listen(respond: (response: ServerResponse) => void): Promise<Listener> {
  const requests: IncomingMessage[] = [];
  const server = createServer((request, response) => {
    requests.push(request);
    respond(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const listener = { server, port: address.port, requests };
  listeners.push(listener);
  return listener;
}

// Slack URLs are fixed, so the client's fetch is pointed at a local server that
// redirects to a second local server standing in for any other host.
async function clientBehindRedirect() {
  const elsewhere = await listen((response) => {
    response.writeHead(200).end("{}");
  });
  const slack = await listen((response) => {
    response.writeHead(302, { location: `http://127.0.0.1:${elsewhere.port}/stolen` }).end();
  });
  const client = createSlackBotClient({
    tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
    fetch: (input, init) => {
      const original = new URL(input instanceof Request ? input.url : input);
      return fetch(`http://127.0.0.1:${slack.port}${original.pathname}${original.search}`, init);
    },
  });
  return { client, slack, elsewhere };
}

async function assertRefusedWithoutFollowing(
  call: (client: SlackBotClient) => Promise<unknown>,
): Promise<void> {
  const { client, slack, elsewhere } = await clientBehindRedirect();

  await assert.rejects(call(client), /fetch failed/u);

  assert.equal(slack.requests.length, 1);
  assert.equal(elsewhere.requests.length, 0);
}

describe("Slack API redirects", () => {
  it("does not follow a redirect on a POST call", async () => {
    await assertRefusedWithoutFollowing((client) =>
      client.sendMessage({
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        threadTs: "1700000000.000000",
        content: "hello",
      }),
    );
  });

  it("does not follow a redirect on a query call", async () => {
    await assertRefusedWithoutFollowing((client) => {
      if (client.lookupUserName === undefined) throw new Error("no lookupUserName");
      return client.lookupUserName({ organizationId: "org-1", teamId: "T1", userId: "U1" });
    });
  });
});
