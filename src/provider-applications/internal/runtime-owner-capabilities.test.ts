import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import type { AuthServer } from "../../auth/server.js";
import { createTestDatabase } from "../../db/test-utils/embedded.js";
import { seedProject } from "../../db/test-utils/seed-run.js";
import type { ProviderRegistration } from "../../providers/registration.js";
import { createRequestCredentials } from "../../providers/request-credentials.js";
import type { Provider, ProviderApplicationConfiguration } from "../index.js";
import { DynamicProviderRuntime } from "./runtime-owner.js";

/**
 * A Hub whose apps are set up in the dashboard only ever hands out the runtime's own registration.
 * These build each provider's real registration behind it and check nothing is lost on the way.
 */
const PROVIDERS = ["github", "slack", "discord", "linear"] as const;

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
  type: "pkcs8",
  format: "pem",
});

const APPLICATIONS = {
  github: {
    provider: "github",
    appId: "1",
    appSlug: "hub",
    clientId: "client",
    clientSecret: "secret",
    privateKey,
    webhookSecret: "webhook",
  },
  slack: {
    provider: "slack",
    transport: "webhook",
    appId: "A1",
    clientId: "client",
    clientSecret: "secret",
    signingSecret: "signing",
  },
  discord: { provider: "discord", applicationId: "1", clientSecret: "secret", botToken: "bot" },
  linear: { provider: "linear", clientId: "client", clientSecret: "secret", webhookSecret: "hook" },
} satisfies Record<Provider, ProviderApplicationConfiguration>;

const HOSTS = {
  github: ["api.github.com", "uploads.github.com"],
  slack: ["slack.com"],
  discord: ["discord.com"],
  linear: ["api.linear.app"],
} satisfies Record<Provider, string[]>;

async function dashboardConfigured(
  provider: Provider,
  database: Awaited<ReturnType<typeof createTestDatabase>>,
  send?: typeof fetch,
) {
  const unused = () => Promise.reject(new Error("unused"));
  const auth: AuthServer = {
    handle: unused,
    resources: unused,
    resolveOrganizationAccess: unused,
    resolveAccount: unused,
    rejectCookieMutation: () => undefined,
    close: () => Promise.resolve(),
  };
  const runtime = new DynamicProviderRuntime({
    database,
    auth,
    applicationBaseUrl: "https://hub.test",
    ...(send === undefined ? {} : { fetch: send }),
  });
  const candidate = await runtime.prepare({
    provider,
    configuration: APPLICATIONS[provider],
    callbackOrigin: "https://hub.test",
    identity:
      provider === "github"
        ? { provider, id: "1", name: "hub", ownerLogin: "owner" }
        : { provider, id: "1", name: "hub" },
    configurationVersion: 1,
  });
  candidate.publish();
  return runtime;
}

function named(runtime: DynamicProviderRuntime, provider: Provider): ProviderRegistration {
  const found = runtime.registrations().find(({ connection }) => connection.name === provider);
  assert.ok(found);
  return found;
}

/** The capabilities a registration actually offers, by name. */
function offered(registration: ProviderRegistration) {
  return {
    capabilities: Object.entries(registration)
      .filter(([key, value]) => value !== undefined && key !== "configurationSnapshot")
      .map(([key]) => key)
      .toSorted(),
    outputs: registration.outputs.map(({ type }) => type).toSorted(),
    requests: registration.requests.map(({ name }) => name).toSorted(),
  };
}

describe("a provider app set up in the dashboard", () => {
  it.each(PROVIDERS)("offers everything the %s app offers", async (provider) => {
    const runtime = await dashboardConfigured(provider, await createTestDatabase());
    const app = runtime["slot"](provider).active?.registration;
    assert.ok(app);
    const stable = offered(named(runtime, provider));
    const own = offered(app);
    for (const list of ["capabilities", "outputs", "requests"] as const) {
      assert.deepEqual(
        own[list].filter((name) => !stable[list].includes(name)),
        [],
        `${list} the runtime does not forward`,
      );
    }
    assert.deepEqual(named(runtime, provider).requestCredential?.hosts, HOSTS[provider]);
  });

  it.each([
    ["github", "https://api.github.com/repos/acme/app/pulls", "installation-token"],
    ["slack", "https://slack.com/api/chat.postMessage", "slack-token"],
    ["discord", "https://discord.com/api/v10/channels/123/messages", "bot"],
    ["linear", "https://api.linear.app/graphql", "linear-token"],
  ] as const)("hands a request step the %s connection's token", async (provider, url, token) => {
    const organizationId = randomUUID();
    const connection = { id: randomUUID(), organizationId, providerApplicationId: "1", slug: "c" };
    const database = await createTestDatabase({
      organizationIds: [organizationId],
      githubConnections:
        provider === "github"
          ? [
              {
                ...connection,
                installationId: 42,
                accountId: "7",
                accountLogin: "acme",
                accountType: "Organization",
                status: "active",
              },
            ]
          : [],
      slackConnections:
        provider === "slack"
          ? [
              {
                ...connection,
                teamId: "T1",
                teamName: "Acme",
                botUserId: "U1",
                botAccessToken: "slack-token",
                scopes: [],
              },
            ]
          : [],
      discordConnections:
        provider === "discord" ? [{ ...connection, guildId: "G1", guildName: "Acme" }] : [],
      linearConnections:
        provider === "linear"
          ? [
              {
                ...connection,
                linearOrganizationId: "L1",
                linearOrganizationName: "Acme",
                appUserId: "U1",
                accessToken: "linear-token",
                refreshToken: "refresh",
                accessTokenExpiresAt: new Date(Date.now() + 86_400_000),
                scopes: [],
              },
            ]
          : [],
    });
    const { projectId } = await seedProject(database, organizationId);
    const send: typeof fetch = async () =>
      Response.json(
        provider === "discord"
          ? { guild_id: "G1" }
          : { token: "installation-token", expires_at: "2099-01-01T00:00:00Z" },
        { status: provider === "github" ? 201 : 200 },
      );
    const runtime = await dashboardConfigured(provider, database, send);
    const credentials = createRequestCredentials(database, runtime.registrations(), undefined);
    assert.ok(credentials);

    const issued = await credentials.token(projectId, "c", "token", {
      method: "GET",
      url: new URL(url),
      body: undefined,
    });

    assert.equal(issued.token, token);
  });
});
