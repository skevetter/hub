import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { respondByPath, respondJson } from "../test-utils/local-routes.js";
import {
  fetchVia,
  respondOk,
  respondRedirect,
  startLocalServer,
  type LocalHandler,
  type LocalServer,
} from "../test-utils/local-server.js";
import { createProviderApplicationVerifier, ProviderVerificationError } from "./index.js";

const servers: LocalServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function verifierWithRoutes(
  routes: (redirect: LocalHandler) => Record<string, LocalHandler>,
) {
  const trap = await startLocalServer(respondOk);
  const provider = await startLocalServer(
    respondByPath(routes(respondRedirect(`${trap.url}/stolen`, 307))),
  );
  servers.push(trap, provider);
  const verifier = createProviderApplicationVerifier({ fetch: fetchVia(provider.url) });
  return { verifier, provider, trap };
}

const discord = {
  provider: "discord" as const,
  applicationId: "100",
  clientSecret: "client-secret-canary",
  botToken: "bot-token-canary",
};
const bot = respondJson({ id: "100", username: "Paseo", bot: true });
const minted = respondJson({ access_token: "minted", token_type: "Bearer" });

function isNetworkFailure(error: unknown): boolean {
  return error instanceof ProviderVerificationError && error.reason === "network";
}

describe("provider application verification redirects", () => {
  it("does not follow a redirect from the GitHub App identity call", async () => {
    const { verifier, trap } = await verifierWithRoutes((redirect) => ({ "/app": redirect }));
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

    await assert.rejects(
      verifier.verify("github", {
        provider: "github",
        appId: "42",
        appSlug: "paseo",
        clientId: "client",
        clientSecret: "secret",
        privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        webhookSecret: "webhook",
      }),
      isNetworkFailure,
    );

    assert.equal(trap.requests.length, 0);
  });

  it("does not follow a redirect from the Discord bot identity call", async () => {
    const { verifier, trap } = await verifierWithRoutes((redirect) => ({
      "/api/v10/users/@me": redirect,
    }));

    await assert.rejects(verifier.verify("discord", discord), isNetworkFailure);

    assert.equal(trap.requests.length, 0);
  });

  it("does not resend the client secret after a redirect from the Discord token call", async () => {
    const { verifier, provider, trap } = await verifierWithRoutes((redirect) => ({
      "/api/v10/users/@me": bot,
      "/api/v10/oauth2/token": redirect,
    }));

    await assert.rejects(verifier.verify("discord", discord), isNetworkFailure);

    const sent = provider.requests.find((request) => request.url?.endsWith("/oauth2/token"));
    assert.match(sent?.headers.authorization ?? "", /^Basic /u);
    assert.equal(trap.requests.length, 0);
  });

  it("does not follow a redirect from the best-effort Discord revoke", async () => {
    const { verifier, provider, trap } = await verifierWithRoutes((redirect) => ({
      "/api/v10/users/@me": bot,
      "/api/v10/oauth2/token": minted,
      "/api/v10/oauth2/token/revoke": redirect,
    }));

    await verifier.verify("discord", discord);

    assert.ok(provider.requests.some((request) => request.url?.endsWith("/oauth2/token/revoke")));
    assert.equal(trap.requests.length, 0);
  });
});
