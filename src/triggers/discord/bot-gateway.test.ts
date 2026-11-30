import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { afterEach, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import {
  createDiscordBotClient,
  DISCORD_LOGIN_TIMEOUT_MS,
  DiscordLoginTimeoutError,
  type DiscordBotClient,
} from "./bot.js";

const FOUR_SHARD_BUDGET = DISCORD_LOGIN_TIMEOUT_MS + 3 * 6_500;
const PACED_SLOT_MS = 5_750;
type RateLimitHeader = "Retry-After" | "X-RateLimit-Reset-After";

interface GatewayOptions {
  stall?: "discovery" | "upgrade";
  rateLimit?: { header?: RateLimitHeader; seconds?: string; times?: number };
  remaining?: number;
  shards?: number;
}

let fixture: Awaited<ReturnType<typeof openGateway>> | undefined;
let bot: DiscordBotClient | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
  const { gateway, client } = await setupGateway({ stall: "discovery" });
  const timedOut = expectDeadline(client);
  const reply = await gateway.discovery;
  const closed = once(reply, "close", { signal: AbortSignal.timeout(2_000) });

  await vi.advanceTimersByTimeAsync(DISCORD_LOGIN_TIMEOUT_MS);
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

  await vi.advanceTimersByTimeAsync(DISCORD_LOGIN_TIMEOUT_MS);
  await timedOut;
  await client.stop();
  await closed;
  vi.useRealTimers();
  await delay(550); // SDK recovery would redial after 500 ms.
  assert.equal(gateway.upgrades, 1);
});

it("terminates a pending WebSocket upgrade at the deadline", async () => {
  const { gateway, client } = await setupGateway({ stall: "upgrade" });
  const timedOut = expectDeadline(client);
  const socket = await gateway.upgrade;
  const closed = once(socket, "end", { signal: AbortSignal.timeout(2_000) });

  await vi.advanceTimersByTimeAsync(DISCORD_LOGIN_TIMEOUT_MS);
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

it.each<RateLimitHeader>(["Retry-After", "X-RateLimit-Reset-After"])(
  "retries discovery after a short %s and reaches READY",
  async (header) => {
    const { gateway, client } = await setupGateway({ rateLimit: { header, seconds: "0.1" } });
    gateway.ws.on("connection", (socket) => answerIdentify(socket, gateway.url));
    await client.start();
    assert.equal(client.getSelfUserId(), "100");
    assert.equal(gateway.discoveryRequests, 2);
    assert.equal(gateway.upgrades, 1);
  },
);

it("clears a long Retry-After wait and never dials after the deadline", async () => {
  const { gateway, client } = await setupGateway({
    rateLimit: { header: "Retry-After", seconds: "60" },
  });
  useFakeLoginClock();
  const timedOut = assert.rejects(client.start(), {
    name: "DiscordLoginTimeoutError",
    timeoutMs: DISCORD_LOGIN_TIMEOUT_MS,
  });
  const reply = await gateway.discovery;
  await once(reply, "close", { signal: AbortSignal.timeout(2_000) });
  await waitForTimers(3);

  await vi.advanceTimersByTimeAsync(DISCORD_LOGIN_TIMEOUT_MS);
  await timedOut;
  await client.stop();
  assert.equal(reply.writableFinished, false);
  assert.equal(vi.getTimerCount(), 0);
  assert.equal(gateway.discoveryRequests, 1);
  assert.equal(gateway.upgrades, 0);
});

it("waits before retrying a rate-limited discovery that names no delay", async () => {
  const { gateway, client } = await setupGateway({ rateLimit: {} });
  useFakeLoginClock();
  const timedOut = assert.rejects(client.start(), { name: "DiscordLoginTimeoutError" });
  const reply = await gateway.discovery;
  await once(reply, "close", { signal: AbortSignal.timeout(2_000) });
  await waitForTimers(3);

  await vi.advanceTimersByTimeAsync(999);
  assert.equal(gateway.discoveryRequests, 1);
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => assert.equal(gateway.discoveryRequests, 2));

  await vi.advanceTimersByTimeAsync(DISCORD_LOGIN_TIMEOUT_MS);
  await timedOut;
});

it("stops retrying a discovery rate limit after a bounded number of attempts", async () => {
  const { gateway, client } = await setupGateway({
    rateLimit: { header: "Retry-After", seconds: "0.1", times: 1_000 },
  });
  useFakeLoginClock();
  const result: { error?: unknown; done: boolean } = { done: false };
  const settled = (async () => {
    try {
      await client.start();
    } catch (error) {
      result.error = error;
    }
    result.done = true;
  })();
  for (let step = 0; step < 200 && !result.done; step += 1) {
    await setImmediate();
    await vi.advanceTimersByTimeAsync(100);
  }
  await settled;

  assert.ok(result.error instanceof Error);
  assert.match(result.error.name, /^RateLimitError/);
  assert.equal(gateway.discoveryRequests, 31);
});

it("allows four shards in a single identify bucket to reach READY", async () => {
  const { gateway, client } = await setupGateway({ shards: 4 });
  const identifies = new EventEmitter();
  gateway.ws.on("connection", (socket) =>
    answerIdentify(socket, gateway.url, () => identifies.emit("identify")),
  );
  useFakeLoginClock();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const firstIdentify = once(identifies, "identify");
  const started = client.start();
  await firstIdentify;
  await waitForTimers(2);
  for (let slot = 1; slot < 4; slot++) {
    const identified = once(identifies, "identify");
    await vi.advanceTimersByTimeAsync(PACED_SLOT_MS);
    await identified;
  }
  await started;
  assert.equal(client.getSelfUserId(), "100");
  assert.equal(gateway.upgrades, 4);
}, 5_000);

it("expires at the extended budget and cancels queued identifies", async () => {
  const { gateway, client } = await setupGateway({
    stall: "discovery",
    shards: 4,
  });
  useFakeLoginClock();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const timedOut = assert.rejects(client.start(), {
    name: "DiscordLoginTimeoutError",
    timeoutMs: FOUR_SHARD_BUDGET,
  });
  const reply = await gateway.discovery;
  await vi.advanceTimersByTimeAsync(1_000);
  const peers = await discoverPeers(gateway, reply);

  await vi.advanceTimersByTimeAsync(FOUR_SHARD_BUDGET - 2_000);
  let identified = 0;
  const ready = () => {
    identified += 1;
  };
  for (const socket of peers.slice(0, 3)) answerIdentify(socket, gateway.url, ready);
  await waitForTimers(2);
  const closed = Promise.all(peers.map((peer) => once(peer, "close")));
  await vi.advanceTimersByTimeAsync(999);
  assert.equal(gateway.ws.clients.size, 4);
  await vi.advanceTimersByTimeAsync(1);
  await timedOut;
  await client.stop();
  await closed;
  assert.equal(vi.getTimerCount(), 0);
  assert.equal(identified, 1);
  assert.equal(gateway.upgrades, 4);
}, 5_000);

it("starts no identify waits when Discord reports no remaining sessions", async () => {
  const { gateway, client } = await setupGateway({ remaining: 0, shards: 4 });
  useFakeLoginClock();
  await assert.rejects(client.start(), /Not enough sessions remaining/u);
  await client.stop();
  assert.equal(vi.getTimerCount(), 0);
  assert.equal(gateway.discoveryRequests, 1);
  assert.equal(gateway.upgrades, 0);
});

async function discoverPeers(
  gateway: Awaited<ReturnType<typeof openGateway>>,
  reply: ServerResponse,
) {
  const connected = Promise.withResolvers<WebSocket[]>();
  gateway.ws.on("connection", () => {
    if (gateway.ws.clients.size === 4) connected.resolve([...gateway.ws.clients]);
  });
  gateway.sendDiscovery(reply);
  return connected.promise;
}

function useFakeLoginClock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
}

async function waitForTimers(count: number) {
  const signal = AbortSignal.timeout(2_000);
  while (vi.getTimerCount() < count) await delay(1, undefined, { signal });
}

function expectDeadline(client: DiscordBotClient) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return assert.rejects(
    client.start(),
    (error: unknown) =>
      error instanceof DiscordLoginTimeoutError && error.timeoutMs === DISCORD_LOGIN_TIMEOUT_MS,
  );
}

async function setupGateway(options: GatewayOptions = {}) {
  vi.stubEnv("SHARDS", undefined);
  vi.stubEnv("SHARD_COUNT", String(options.shards ?? 1));
  fixture = await openGateway(options);
  bot = createDiscordBotClient({
    token: "test-token",
    restOptions: { api: fixture.api },
  });
  return { gateway: fixture, client: bot };
}

async function openGateway(options: GatewayOptions) {
  const discovery = Promise.withResolvers<ServerResponse>();
  const connection = Promise.withResolvers<WebSocket>();
  const ws = new WebSocketServer({ noServer: true });
  const rest = createDiscoveryServer(options, discovery.resolve);
  const { server } = rest;
  const transport = attachGatewayUpgrade(server, ws, options.stall === "upgrade");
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
    upgrade: transport.upgrade,
    connection: connection.promise,
    get discoveryRequests() {
      return rest.requests;
    },
    get upgrades() {
      return transport.upgrades;
    },
    sendDiscovery: (reply: ServerResponse) => sendDiscovery(reply, url, options),
    async close() {
      const closed = Promise.all([once(server, "close"), once(ws, "close")]);
      server.close();
      server.closeAllConnections();
      for (const socket of transport.sockets) socket.destroy();
      ws.close();
      await closed;
    },
  };
}

function createDiscoveryServer(
  options: GatewayOptions,
  onDiscovery: (reply: ServerResponse) => void,
) {
  let requests = 0;
  const server = createServer((request, reply) => {
    if (request.url !== "/v10/gateway/bot") {
      reply.writeHead(404).end();
      return;
    }
    requests += 1;
    onDiscovery(reply);
    if (options.rateLimit !== undefined && requests <= (options.rateLimit.times ?? 1)) {
      reply.writeHead(429, {
        ...(options.rateLimit.header === undefined
          ? {}
          : { [options.rateLimit.header]: options.rateLimit.seconds ?? "0" }),
        "X-RateLimit-Bucket": "discovery",
        "X-RateLimit-Remaining": "0",
      });
      reply.write('{"message":');
      return;
    }
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");
    if (options.stall !== "discovery") {
      sendDiscovery(reply, `ws://127.0.0.1:${address.port}`, options);
    }
  });
  return {
    server,
    get requests() {
      return requests;
    },
  };
}

function attachGatewayUpgrade(server: Server, ws: WebSocketServer, stall: boolean) {
  const sockets = new Set<Duplex>();
  const upgrade = Promise.withResolvers<Duplex>();
  let upgrades = 0;
  server.on("upgrade", (request, socket, head) => {
    upgrades += 1;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    upgrade.resolve(socket);
    if (stall) {
      socket.resume();
      return;
    }
    ws.handleUpgrade(request, socket, head, (peer) => ws.emit("connection", peer));
  });
  return {
    sockets,
    upgrade: upgrade.promise,
    get upgrades() {
      return upgrades;
    },
  };
}

function sendDiscovery(reply: ServerResponse, url: string, options: GatewayOptions) {
  reply.writeHead(200, { "content-type": "application/json" }).end(
    JSON.stringify({
      url,
      shards: options.shards ?? 1,
      session_start_limit: {
        total: 100,
        remaining: options.remaining ?? 100,
        reset_after: 900_000,
        max_concurrency: 1,
      },
    }),
  );
}

function answerIdentify(socket: WebSocket, url: string, onIdentify?: () => void) {
  socket.on("message", (data) => {
    assert.ok(Buffer.isBuffer(data));
    const packet: unknown = JSON.parse(data.toString("utf8"));
    if (typeof packet !== "object" || packet === null || Reflect.get(packet, "op") !== 2) return;
    onIdentify?.();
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
