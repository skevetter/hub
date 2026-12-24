import assert from "node:assert/strict";
import type { Server } from "node:http";
import { afterEach, describe, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { createLogger } from "../logger.js";
import { createFetchServer } from "./node-server.js";

const SECRET = "edge-secret-value";
const HEADER = "x-paseo-origin-secret";

describe("origin secret", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
    );
  });

  async function start(originSecret?: string) {
    const lines: string[] = [];
    const logger = createLogger({ write: (line) => void lines.push(line) });
    logger.level = "warn";
    const reached: string[] = [];
    const sockets = new WebSocketServer({ noServer: true });
    const server = createFetchServer(
      (request) => {
        reached.push(new URL(request.url).pathname);
        return new Response("ok");
      },
      {
        logger,
        ...(originSecret === undefined ? {} : { originSecret }),
        handleUpgrade: (request, socket, head) => {
          sockets.handleUpgrade(request, socket, head, (client) => client.close());
        },
      },
    );
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    return { origin: `http://127.0.0.1:${address.port}`, reached, lines };
  }

  async function status(origin: string, path: string, headers: Record<string, string> = {}) {
    const response = await fetch(`${origin}${path}`, { headers });
    await response.text();
    return response.status;
  }

  function upgradeStatus(origin: string, headers: Record<string, string>): Promise<number> {
    const socket = new WebSocket(`${origin.replace("http", "ws")}/api/daemons/socket`, {
      headers,
    });
    return new Promise((resolve, reject) => {
      socket.once("open", () => resolve(101));
      socket.once("unexpected-response", (_request, response) => {
        resolve(response.statusCode ?? 0);
        response.resume();
      });
      socket.once("error", reject);
    });
  }

  it.each([undefined, ""])("admits everything when the secret is %j", async (secret) => {
    const { origin, reached } = await start(secret);
    assert.equal(await status(origin, "/api/projects"), 200);
    assert.equal(await upgradeStatus(origin, {}), 101);
    assert.deepEqual(reached, ["/api/projects"]);
  });

  it("refuses requests and upgrades without the secret, except the health check", async () => {
    const { origin, reached, lines } = await start(SECRET);
    assert.equal(await status(origin, "/api/projects?token=private"), 403);
    assert.equal(await status(origin, "/api/projects", { [HEADER]: "wrong" }), 403);
    assert.equal(await upgradeStatus(origin, {}), 403);
    assert.equal(await status(origin, "/health"), 200);
    assert.equal(await status(origin, "/api/projects", { [HEADER]: SECRET }), 200);
    assert.equal(await upgradeStatus(origin, { [HEADER]: SECRET }), 101);
    assert.deepEqual(reached, ["/health", "/api/projects"]);
    // One warning for the refused GET and one for the refused upgrade, without query strings.
    assert.equal(lines.length, 2);
    assert.ok(!lines.join("").includes("private"));
  });
});
