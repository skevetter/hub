import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { AuthServer } from "../auth/server.js";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import type { OutboundRequest } from "../workflows/http-request.js";
import { createKeyCipher } from "./cipher.js";
import { StoredKeyDashboard } from "./dashboard.js";
import { createStoredKeys } from "./keys.js";

function signedInAs(userId: string): AuthServer {
  const unused = () => Promise.reject(new Error("unused"));
  return {
    handle: () => Promise.resolve(new Response()),
    resources: unused,
    resolveOrganizationAccess: unused,
    resolveAccount: () =>
      Promise.resolve({
        session: { id: "session-1", activeOrganizationId: "org-1" },
        account: { id: userId, name: "User", email: "user@example.test" },
        isInstanceOperator: false,
      }),
    rejectCookieMutation: () => undefined,
    close: () => Promise.resolve(),
  };
}

async function dashboardFor(role: "owner" | "admin" | "member") {
  const database = await createTestDatabase({
    memberships: [
      {
        userId: "user-1",
        organizationId: "org-1",
        organizationName: "Acme",
        organizationSlug: "acme",
        membershipId: "member-1",
        role,
      },
    ],
  });
  const storedKeys = createStoredKeys(database, createKeyCipher("k".repeat(32)));
  const sent: OutboundRequest[] = [];
  const dashboard = new StoredKeyDashboard({
    database,
    auth: signedInAs("user-1"),
    storedKeys,
    sendRequest: (outbound) => {
      sent.push(outbound);
      if (outbound.url.host === "gitlab.com") return Promise.reject(new Error("timed out"));
      return Promise.resolve({ status: 401, contentType: "", body: "secret", truncated: false });
    },
  });
  return { database, dashboard, sent };
}

const request = new Request("https://hub.example.com");
const key = { name: "tracker", hosts: ["api.example.com"], value: "secret-value" };

describe("stored key dashboard", () => {
  it("refuses a member every operation", async () => {
    const { database, dashboard } = await dashboardFor("member");
    await assert.rejects(dashboard.list(request, "acme"), /forbidden/u);
    await assert.rejects(dashboard.save(request, "acme", key), /forbidden/u);
    await assert.rejects(dashboard.remove(request, "acme", "tracker"), /forbidden/u);
    assert.deepEqual(await database.storedKeys.list("org-1"), []);
  });

  it("lets an admin save a key and never returns its value", async () => {
    const { dashboard } = await dashboardFor("admin");
    await dashboard.save(request, "acme", key);
    const listed = await dashboard.list(request, "acme");
    assert.deepEqual(
      listed.keys.map(({ name, hosts }) => ({ name, hosts })),
      [{ name: "tracker", hosts: ["api.example.com"] }],
    );
    assert.ok(!JSON.stringify(listed).includes(key.value));
  });

  it("tests a service key with one GET and returns only the status", async () => {
    const { dashboard, sent } = await dashboardFor("owner");
    await dashboard.save(request, "acme", {
      name: "sentry",
      hosts: ["sentry.io"],
      value: "secret-value",
    });
    const result = await dashboard.test(request, "acme", { serviceId: "sentry", name: "sentry" });
    assert.deepEqual(result, { outcome: "answered", status: 401 });
    assert.deepEqual(
      sent.map(({ method, url, headers }) => ({ method, url: url.href, headers })),
      [
        {
          method: "GET",
          url: "https://sentry.io/api/0/organizations/",
          headers: { authorization: "Bearer secret-value" },
        },
      ],
    );
  });

  it("refuses to test a key at a host it was not saved for, or for an unknown service", async () => {
    const { dashboard, sent } = await dashboardFor("owner");
    await dashboard.save(request, "acme", { ...key, name: "sentry" });
    await assert.rejects(
      dashboard.test(request, "acme", { serviceId: "sentry", name: "sentry" }),
      /not_found/u,
    );
    await assert.rejects(
      dashboard.test(request, "acme", { serviceId: "nope", name: "sentry" }),
      /not_found/u,
    );
    assert.equal(sent.length, 0);
  });

  it("says which host could not be reached", async () => {
    const { dashboard } = await dashboardFor("owner");
    await dashboard.save(request, "acme", {
      name: "gitlab",
      hosts: ["gitlab.com"],
      value: "secret-value",
    });
    assert.deepEqual(
      await dashboard.test(request, "acme", { serviceId: "gitlab", name: "gitlab" }),
      { outcome: "unreachable", host: "gitlab.com" },
    );
  });
});
