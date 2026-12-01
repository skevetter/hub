import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { respondByPath, respondJson } from "../test-utils/local-routes.js";
import {
  fetchVia,
  respondRedirect,
  startLocalServer,
  type LocalServer,
} from "../test-utils/local-server.js";
import { createGitHubAuth, type GitHubAuth } from "./github.js";
import { GITHUB_API_ORIGIN } from "./github-progress-fetch.js";

const servers: LocalServer[] = [];
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
  format: "pem",
  type: "pkcs8",
});
const token = "ghs_installation_token_canary";
const locationQuery = "query-canary";
const botPath = "/users/example%5Bbot%5D";
const identity = { id: 42, login: "example[bot]" };
const renamedPath = "/repositories/42/issues/7/comments";

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function authWithRedirects(location: string) {
  const github = await startLocalServer(
    respondByPath({
      [botPath]: respondRedirect(location, 307),
      "/repos/acme/old/issues/7/comments": respondRedirect(location, 301),
      "/app/installations/142/access_tokens": respondJson({
        token,
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      }),
      [renamedPath]: respondJson([]),
    }),
  );
  servers.push(github);
  const localFetch = fetchVia(github.url);
  const auth = createGitHubAuth({
    appId: "12345",
    privateKey,
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      return url.origin === GITHUB_API_ORIGIN ? localFetch(input, init) : fetch(input, init);
    },
    octokitPlugins: { retry: false, throttle: false },
  });
  return { auth, github };
}

async function readComments(auth: GitHubAuth, progress: boolean) {
  const octokit = await auth.createInstallationOctokit(
    142,
    progress ? { retries: "off" } : undefined,
  );
  const response = await octokit.request(
    "GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
    {
      owner: "acme",
      repo: "old",
      issue_number: 7,
    },
  );
  return response.data;
}

describe("GitHub Octokit redirects", () => {
  it.each([
    ["plain", (auth: GitHubAuth) => auth.getAppBotIdentity("example", token)],
    ["progress", (auth: GitHubAuth) => readComments(auth, true)],
  ] as const)("refuses a cross-origin redirect on the %s path", async (_path, request) => {
    const trap = await startLocalServer(respondJson(identity));
    servers.push(trap);
    const { auth, github } = await authWithRedirects(`${trap.url}/trap?q=${locationQuery}`);

    await assert.rejects(request(auth), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /^(Cross-origin redirect refused|GitHub progress request failed)$/u,
      );
      assert.equal(error.message.includes(token), false);
      assert.equal(error.message.includes(locationQuery), false);
      return true;
    });

    assert.equal(github.requests.at(-1)?.headers.authorization, `token ${token}`);
    assert.equal(trap.requests.length, 0);
  });

  it.each([false, true])(
    "follows a renamed repository redirect (progress: %s)",
    async (progress) => {
      const { auth, github } = await authWithRedirects(renamedPath);

      assert.deepEqual(await readComments(auth, progress), []);
      assert.deepEqual(
        github.requests.slice(1).map(({ url, headers }) => [url, headers.authorization]),
        [
          ["/repos/acme/old/issues/7/comments", `token ${token}`],
          [renamedPath, `token ${token}`],
        ],
      );
    },
  );
});
