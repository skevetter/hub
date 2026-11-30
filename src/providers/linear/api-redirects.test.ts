import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import type { LinearConnectionRecord } from "../../db/types.js";
import {
  fetchVia,
  respondOk,
  respondRedirect,
  startLocalServer,
  type LocalServer,
} from "../../test-utils/local-server.js";
import { createLinearApiClient } from "./client.js";

const servers: LocalServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const connection: LinearConnectionRecord = {
  id: "connection-1",
  organizationId: "hub-org",
  slug: "acme-linear",
  providerApplicationId: "linear-app",
  linearOrganizationId: "linear-org",
  linearOrganizationName: "Acme",
  appUserId: "app-user",
  accessToken: "access-token-canary",
  refreshToken: "refresh-token-canary",
  accessTokenExpiresAt: null,
  scopes: ["comments:create", "read"],
};

async function apiBehindRedirect() {
  const trap = await startLocalServer(respondOk);
  const linear = await startLocalServer(respondRedirect(`${trap.url}/stolen`, 307));
  servers.push(trap, linear);
  const api = createLinearApiClient({
    connectionForLinearOrganization: () => Promise.resolve(connection),
    withLinearConnectionRefresh: (_organizationId, operation) =>
      operation(connection, () => Promise.resolve()),
    connectionClient: { refresh: () => Promise.reject(new Error("unused")) },
    fetch: fetchVia(linear.url),
  });
  return { api, linear, trap };
}

describe("Linear API client redirects", () => {
  it("does not follow a redirect on a read query", async () => {
    const { api, linear, trap } = await apiBehindRedirect();

    await assert.rejects(
      api.readIssueComments({
        linearOrganizationId: "linear-org",
        issueId: "issue-1",
        beforeCreatedAt: "2023-11-14T22:13:19.003Z",
      }),
    );

    assert.equal(linear.requests[0]?.headers.authorization, "Bearer access-token-canary");
    assert.equal(trap.requests.length, 0);
  });

  it("does not follow a redirect on a write", async () => {
    const { api, trap } = await apiBehindRedirect();

    await assert.rejects(
      api.createComment({ linearOrganizationId: "linear-org", issueId: "issue-1", body: "Done" }),
    );

    assert.equal(trap.requests.length, 0);
  });
});
