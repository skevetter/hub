import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import {
  respondOk,
  respondRedirect,
  startLocalServer,
  type LocalServer,
} from "../../test-utils/local-server.js";
import { createGitHubNotificationsClient, GitHubNotificationsError } from "./client.js";

const servers: LocalServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

it("does not follow a redirect from the notifications API", async () => {
  const trap = await startLocalServer(respondOk);
  const github = await startLocalServer(respondRedirect(`${trap.url}/stolen`, 301));
  servers.push(trap, github);
  const client = createGitHubNotificationsClient({ token: "token-canary", apiRoot: github.url });

  await assert.rejects(
    client.list({ since: new Date("2026-11-14T09:00:00.000Z"), lastModified: null }),
    (error: unknown) =>
      error instanceof GitHubNotificationsError &&
      error.message.includes("fetch failed") &&
      !error.message.includes("token-canary"),
  );

  assert.equal(github.requests.length, 1);
  assert.equal(trap.requests.length, 0);
});

it("scrubs the token from a transport failure message", async () => {
  const client = createGitHubNotificationsClient({
    token: "token-canary",
    fetch: () => Promise.reject(new Error("fetch failed: token-canary")),
  });

  await assert.rejects(
    client.list({ since: new Date("2026-11-14T09:00:00.000Z"), lastModified: null }),
    (error: unknown) =>
      error instanceof GitHubNotificationsError &&
      error.message.includes("[redacted]") &&
      !error.message.includes("token-canary"),
  );
});
