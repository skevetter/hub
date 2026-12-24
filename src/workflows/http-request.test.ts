import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { afterEach, describe, it } from "vitest";
import {
  respondOk,
  respondRedirect,
  startLocalServer,
  type LocalHandler,
  type LocalServer,
} from "../test-utils/local-server.js";
import {
  createRequestSender,
  isPublicAddress,
  MAX_RESPONSE_BYTES,
  type Lookup,
  type Request,
} from "./http-request.js";
import { renderRequest } from "./request-render.js";

const servers: LocalServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** Every name resolves to the address given, as a hostile DNS answer would. */
function resolvingTo(address: string): Lookup {
  return (_host, _options, callback) => callback(null, [{ address, family: 4 }]);
}

/** Carries the request over plain HTTP to a server on this machine. */
function toLocalServer(server: LocalServer): Request {
  const { port } = new URL(server.url);
  return (url, options, callback) =>
    httpRequest(new URL(`http://${url.hostname}:${port}${url.pathname}`), options, callback);
}

async function senderFor(handler: LocalHandler) {
  const server = await startLocalServer(handler);
  servers.push(server);
  const send = createRequestSender({
    isAllowedAddress: () => true,
    lookup: resolvingTo("127.0.0.1"),
    request: toLocalServer(server),
  });
  return { server, send };
}

const get = (url: string) => ({
  method: "GET",
  url: new URL(url),
  headers: {},
  signal: AbortSignal.timeout(5_000),
});

describe("outbound request addresses", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "100.64.0.1",
    "169.254.169.254",
    "172.20.0.1",
    "192.168.1.1",
    "0.0.0.0",
    "::1",
    "::ffff:127.0.0.1",
    "fd00::1",
    "fe80::1",
    "64:ff9b::7f00:1",
    "2002:7f00:1::",
    "localhost",
  ])("refuses %s", (address) => {
    assert.equal(isPublicAddress(address), false);
  });

  it.each(["93.184.215.14", "2606:4700::1111"])("allows %s", (address) => {
    assert.equal(isPublicAddress(address), true);
  });

  it.each(["https://127.0.0.1/", "https://[::1]/", "https://2130706433/"])(
    "refuses the literal address in %s",
    async (url) => {
      await assert.rejects(createRequestSender()(get(url)), /public address/u);
    },
  );

  it("refuses a name that resolves to a private address", async () => {
    const send = createRequestSender({ lookup: resolvingTo("10.0.0.5") });
    await assert.rejects(send(get("https://internal.example/")), /public address/u);
  });
});

describe("outbound request responses", () => {
  it("returns a redirect without following it", async () => {
    const trap = await startLocalServer(respondOk);
    servers.push(trap);
    const { send } = await senderFor(respondRedirect(`${trap.url}/stolen`, 307));

    const response = await send(get("https://service.example/"));

    assert.equal(response.status, 307);
    assert.equal(trap.requests.length, 0);
  });

  it("keeps only the start of a large response", async () => {
    const { send } = await senderFor((_request, response) => {
      response.end("x".repeat(MAX_RESPONSE_BYTES * 3));
    });

    const response = await send(get("https://service.example/"));

    assert.equal(response.truncated, true);
    assert.equal(response.body.length, MAX_RESPONSE_BYTES);
  });
});

describe("request rendering", () => {
  const context = { prompt: "..", context: null, inputs: {}, steps: {}, values: {} };

  it("refuses run data that would step out of the path", () => {
    assert.throws(
      () =>
        renderRequest(
          { method: "GET", url: "https://service.example/a/${{ paseo.prompt }}/b" },
          context,
        ),
      /path segment/u,
    );
  });
});
