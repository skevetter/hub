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
const locationFragment = "fragment-canary";
const commentBody = "request-body-canary";
const botPath = "/users/example%5Bbot%5D";
const identity = { id: 42, login: "example[bot]" };
const comment = { id: 43, body: commentBody };
const oldPath = "/repos/acme/old/issues/7/comments";
const renamedPath = "/repositories/42/issues/7/comments";
const commentTarget = { owner: "acme", repo: "old", issue_number: 7 };

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function authWithRedirects(location: string, status = 301) {
  const github = await startLocalServer(
    respondByPath({
      [botPath]: respondRedirect(location, 307),
      [oldPath]: respondRedirect(location, status),
      "/app/installations/142/access_tokens": respondJson({
        token,
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      }),
      [renamedPath]: (request, response) =>
        respondJson(request.method === "POST" ? comment : [])(request, response),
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
    commentTarget,
  );
  return response.data;
}

async function writeComment(auth: GitHubAuth, progress: boolean) {
  const octokit = await auth.createInstallationOctokit(
    142,
    progress ? { retries: "off" } : undefined,
  );
  const response = await octokit.request(
    "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
    { ...commentTarget, body: commentBody },
  );
  return response.data;
}

async function assertRedirectRefused(promise: Promise<unknown>, message: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, message);
    for (const canary of [token, commentBody, locationQuery, locationFragment]) {
      assert.equal(error.message.includes(canary), false);
    }
    return true;
  });
}

describe("GitHub Octokit redirects", () => {
  it.each([
    [
      "plain",
      (auth: GitHubAuth) => auth.getAppBotIdentity("example", token),
      "Cross-origin redirect refused",
    ],
    ["progress", (auth: GitHubAuth) => readComments(auth, true), "GitHub progress request failed"],
  ] as const)("refuses a cross-origin redirect on the %s path", async (_path, request, message) => {
    const trap = await startLocalServer(respondJson(identity));
    servers.push(trap);
    const { auth, github } = await authWithRedirects(
      `${trap.url}/trap?q=${locationQuery}#${locationFragment}`,
    );

    await assertRedirectRefused(request(auth), message);

    assert.equal(github.requests.at(-1)?.headers.authorization, `token ${token}`);
    assert.equal(trap.requests.length, 0);
  });

  it("follows a renamed repository 301 for a plain GET", async () => {
    const { auth, github } = await authWithRedirects(renamedPath);

    assert.deepEqual(await readComments(auth, false), []);
    assert.deepEqual(
      github.requests.slice(1).map(({ url, headers }) => [url, headers.authorization]),
      [
        [oldPath, `token ${token}`],
        [renamedPath, `token ${token}`],
      ],
    );
  });

  it("replays a plain POST to a renamed repository after a 307", async () => {
    const { auth, github } = await authWithRedirects(renamedPath, 307);

    assert.deepEqual(await writeComment(auth, false), comment);
    assert.deepEqual(
      github.requests
        .slice(1)
        .map(({ url, method, body, headers }) => [url, method, body, headers.authorization]),
      [oldPath, renamedPath].map((path) => [
        path,
        "POST",
        JSON.stringify({ body: commentBody }),
        `token ${token}`,
      ]),
    );
  });

  it("refuses a plain POST redirect that would change the method", async () => {
    const { auth, github } = await authWithRedirects(
      `${renamedPath}?q=${locationQuery}#${locationFragment}`,
    );

    await assertRedirectRefused(
      writeComment(auth, false),
      "Redirect would change the request method",
    );
    assert.deepEqual(
      github.requests.slice(1).map(({ url }) => url),
      [oldPath],
    );
  });

  it.each([
    ["GET", 301, readComments],
    ["POST", 307, writeComment],
  ] as const)("refuses a same-origin progress %s %i", async (method, status, request) => {
    const { auth, github } = await authWithRedirects(
      `${renamedPath}?q=${locationQuery}#${locationFragment}`,
      status,
    );

    await assertRedirectRefused(request(auth, true), "GitHub progress request failed");
    assert.deepEqual(
      github.requests.slice(1).map((seen) => [seen.method, seen.url]),
      [[method, oldPath]],
    );
  });
});
