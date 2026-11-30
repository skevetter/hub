import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { afterEach, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { createDiscordBotClient, DiscordLoginTimeoutError, type DiscordBotClient } from "./bot.js";

const LOGIN_TIMEOUT_MS = 2_000;
let fixture: Awaited<ReturnType<typeof openGateway>> | undefined;
let bot: DiscordBotClient | undefined;

afterEach(async () => {
  vi.useRealTimers();
  try {
    await bot?.stop();
  } finally {
    await fixture?.close();
    bot = undefined;
    fixture = undefined;
  }
});

it("aborts delayed discovery and prevents dialing after timeout and stop", async () => {
  const { gateway, client } = await setupGateway("discovery");
  const timedOut = expectDeadline(client);
  const reply = await gateway.discovery;
  const closed = once(reply, "close", { signal: AbortSignal.timeout(2_000) });

  await vi.advanceTimersByTimeAsync(LOGIN_TIMEOUT_MS);
  await timedOut;
  await client.stop();
  await closed;
  assert.equal(reply.writableFinished, false);

  gateway.sendDiscovery(reply);
  await setImmediate();
  assert.equal(gateway.discoveryRequests, 1);
  assert.equal(gateway.upgrades, 0);
});

it("terminates a socket that never sends HELLO without redialing after stop", async () => {
  const { gateway, client } = await setupGateway();
  const timedOut = expectDeadline(client);
  const socket = await gateway.connection;
  const closed = once(socket, "close", { signal: AbortSignal.timeout(2_000) });

  await vi.advanceTimersByTimeAsync(LOGIN_TIMEOUT_MS);
  await timedOut;
  await client.stop();
  await closed;
  vi.useRealTimers();
  await delay(550); // SDK recovery would redial after 500 ms.
  assert.equal(gateway.upgrades, 1);
});

it("terminates a pending WebSocket upgrade at the deadline", async () => {
  const { gateway, client } = await setupGateway("upgrade");
  const timedOut = expectDeadline(client);
  const socket = await gateway.upgrade;
  const closed = once(socket, "end", { signal: AbortSignal.timeout(2_000) });

  await vi.advanceTimersByTimeAsync(LOGIN_TIMEOUT_MS);
  await timedOut;
  await closed;
  assert.equal(gateway.upgrades, 1);
});

it("logs in and stops after a real READY exchange", async () => {
  const { gateway, client } = await setupGateway();
  gateway.ws.on("connection", (socket) => answerIdentify(socket, gateway.url));

  await client.start();
  assert.equal(client.getSelfUserId(), "100");
  await client.stop();
  assert.equal(gateway.upgrades, 1);
});

it("preserves classification for a real 4004 close", async () => {
  const { gateway, client } = await setupGateway();
  gateway.ws.on("connection", (socket) => socket.close(4004));

  await assert.rejects(client.start(), {
    name: "DiscordGatewayError",
    code: "credentialsRejected",
    gatewayCloseCode: 4004,
    gatewayFailure: "authenticationFailed",
  });
});

function expectDeadline(client: DiscordBotClient) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return assert.rejects(client.start(), DiscordLoginTimeoutError);
}

async function setupGateway(stall?: "discovery" | "upgrade") {
  fixture = await openGateway(stall);
  bot = createDiscordBotClient({
    token: "test-token",
    loginTimeoutMs: LOGIN_TIMEOUT_MS,
    restOptions: { api: fixture.api },
  });
  return { gateway: fixture, client: bot };
}

async function openGateway(stall?: "discovery" | "upgrade") {
  const discovery = Promise.withResolvers<ServerResponse>();
  const upgrade = Promise.withResolvers<Duplex>();
  const connection = Promise.withResolvers<WebSocket>();
  const ws = new WebSocketServer({ noServer: true });
  const sockets = new Set<Duplex>();
  let discoveryRequests = 0;
  let upgrades = 0;
  const server = createServer((request, reply) => {
    if (request.url !== "/v10/gateway/bot") {
      reply.writeHead(404).end();
      return;
    }
    discoveryRequests += 1;
    discovery.resolve(reply);
    if (stall !== "discovery") sendDiscovery(reply, url);
  });
  server.on("upgrade", (request, socket, head) => {
    upgrades += 1;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    upgrade.resolve(socket);
    if (stall === "upgrade") {
      socket.resume();
      return;
    }
    ws.handleUpgrade(request, socket, head, (peer) => ws.emit("connection", peer));
  });
  ws.on("connection", connection.resolve);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const api = `http://127.0.0.1:${address.port}`;
  const url = `ws://127.0.0.1:${address.port}`;

  return {
    api,
    url,
    ws,
    discovery: discovery.promise,
    upgrade: upgrade.promise,
    connection: connection.promise,
    get discoveryRequests() {
      return discoveryRequests;
    },
    get upgrades() {
      return upgrades;
    },
    sendDiscovery: (reply: ServerResponse) => sendDiscovery(reply, url),
    async close() {
      const closed = Promise.all([once(server, "close"), once(ws, "close")]);
      server.close();
      server.closeAllConnections();
      for (const socket of sockets) socket.destroy();
      ws.close();
      await closed;
    },
  };
}

function sendDiscovery(reply: ServerResponse, url: string) {
  reply.writeHead(200, { "content-type": "application/json" }).end(
    JSON.stringify({
      url,
      shards: 1,
      session_start_limit: { total: 100, remaining: 100, reset_after: 60_000, max_concurrency: 1 },
    }),
  );
}

function answerIdentify(socket: WebSocket, url: string) {
  socket.on("message", (data) => {
    assert.ok(Buffer.isBuffer(data));
    const packet: unknown = JSON.parse(data.toString("utf8"));
    if (typeof packet !== "object" || packet === null || Reflect.get(packet, "op") !== 2) return;
    socket.send(
      JSON.stringify({
        op: 0,
        t: "READY",
        s: 1,
        d: {
          v: 10,
          user: { id: "100", username: "Bot", bot: true, discriminator: "0", avatar: null },
          guilds: [],
          session_id: "session",
          resume_gateway_url: url,
          application: { id: "100", flags: 0 },
        },
      }),
    );
  });
  socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
}
