import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import {
  fetchVia,
  respondOk,
  respondRedirect,
  startLocalServer,
  type LocalServer,
} from "../../test-utils/local-server.js";
import { createLinearConnectionClient } from "./client.js";

const servers: LocalServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function clientBehindRedirect(status: number) {
  const trap = await startLocalServer(respondOk);
  const linear = await startLocalServer(respondRedirect(`${trap.url}/stolen`, status));
  servers.push(trap, linear);
  const client = createLinearConnectionClient({
    clientId: "client-id",
    clientSecret: "client-secret-canary",
    publicBaseUrl: "https://hub.example.test",
    fetch: fetchVia(linear.url),
  });
  return { client, linear, trap };
}

describe("Linear connection client redirects", () => {
  it.each([307, 308, 302])(
    "does not resend the client secret after a %s from the code exchange",
    async (status) => {
      const { client, linear, trap } = await clientBehindRedirect(status);

      await assert.rejects(client.exchangeCode("code-1"));

      assert.match(linear.requests[0]?.body ?? "", /client_secret=client-secret-canary/u);
      assert.equal(trap.requests.length, 0);
    },
  );

  it("does not resend the client secret after a redirect from the token refresh", async () => {
    const { client, linear, trap } = await clientBehindRedirect(307);

    await assert.rejects(client.refresh("refresh-token-canary"));

    assert.match(linear.requests[0]?.body ?? "", /client_secret=client-secret-canary/u);
    assert.equal(trap.requests.length, 0);
  });

  it("does not resend the client secret after a redirect from the revoke", async () => {
    const { client, linear, trap } = await clientBehindRedirect(307);

    await assert.rejects(client.revoke("access-token-canary"), /fetch failed/u);

    assert.match(linear.requests[0]?.body ?? "", /client_secret=client-secret-canary/u);
    assert.equal(trap.requests.length, 0);
  });
});
