import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { GitHubProviderPort, githubInstallation } from "../../test-utils/github-connection.js";
import { respondByPath, respondJson } from "../../test-utils/local-routes.js";
import {
  fetchVia,
  respondOk,
  respondRedirect,
  startLocalServer,
  type LocalHandler,
  type LocalServer,
} from "../../test-utils/local-server.js";
import { createGitHubConnectionClient } from "./client.js";

const servers: LocalServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function clientWithRoutes(routes: (redirect: LocalHandler) => Record<string, LocalHandler>) {
  const trap = await startLocalServer(respondOk);
  const github = await startLocalServer(
    respondByPath(routes(respondRedirect(`${trap.url}/stolen`, 307))),
  );
  servers.push(trap, github);
  const port = new GitHubProviderPort({ installation: githubInstallation(142) });
  const client = createGitHubConnectionClient({
    ...port.options(),
    clientSecret: "client-secret-canary",
    fetch: fetchVia(github.url),
  });
  return { client, github, trap };
}

const exchanged = respondJson({ access_token: "user-token-canary" });
const installationsPage = respondJson({ installations: [{ id: 142 }] });
const input = { code: "code-1", verifier: "verifier-1", installationId: 142 };

describe("GitHub connection client redirects", () => {
  it("does not resend the client secret after a redirect from the token exchange", async () => {
    const { client, github, trap } = await clientWithRoutes((redirect) => ({
      "/login/oauth/access_token": redirect,
    }));

    await assert.rejects(client.verifyUserInstallation(input), /fetch failed/u);

    assert.match(github.requests[0]?.body ?? "", /client-secret-canary/u);
    assert.equal(trap.requests.length, 0);
  });

  it("does not follow a redirect from the user installations call", async () => {
    const { client, trap } = await clientWithRoutes((redirect) => ({
      "/login/oauth/access_token": exchanged,
      "/user/installations": redirect,
    }));

    await assert.rejects(client.verifyUserInstallation(input), /fetch failed/u);

    assert.equal(trap.requests.length, 0);
  });

  it("does not follow a redirect from the organization membership call", async () => {
    const { client, trap } = await clientWithRoutes((redirect) => ({
      "/login/oauth/access_token": exchanged,
      "/user/installations": installationsPage,
      "/user/memberships/orgs/acme": redirect,
    }));

    await assert.rejects(client.verifyUserInstallation(input), /fetch failed/u);

    assert.equal(trap.requests.length, 0);
  });
});
