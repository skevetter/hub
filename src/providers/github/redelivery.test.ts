import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, it, vi } from "vitest";
import { ProjectConfigurationStore } from "../../configuration/store.js";
import { createTestDatabase } from "../../db/test-utils/embedded.js";
import { UNLIMITED_TEMPLATE } from "../../entitlements/catalog.js";
import { EntitlementsService } from "../../entitlements/service.js";
import {
  enrollTestDaemon,
  TEST_DAEMON_ID,
  TEST_DAEMON_SLUG,
} from "../../test-utils/project-configuration.js";
import { compileTriggerDocument } from "../../triggers/configuration/index.js";
import { createGitHubTriggerProvider } from "../../triggers/github/provider.js";
import { createWebhookSource } from "../../triggers/github/webhook.js";
import { createDurableWorkflowHandler } from "../../workflows/engine.js";
import {
  createGitHubDeliveriesApi,
  type GitHubDeliveriesApi,
  type GitHubDelivery,
} from "./deliveries-client.js";
import { MissedEventRecovery } from "./redelivery.js";

const NOW = Date.parse("2026-05-19T12:00:00.000Z");
const HOUR = 60 * 60_000;
const INSTALLATION = 4242;
const silent = { info: () => undefined, warn: () => undefined };

interface Attempt extends Partial<GitHubDelivery> {
  guid: string;
  hoursAgo?: number;
}

function attempt({ hoursAgo = 1, ...rest }: Attempt): GitHubDelivery {
  return {
    id: `${rest.guid}-${String(hoursAgo)}`,
    deliveredAt: new Date(NOW - hoursAgo * HOUR),
    redelivery: false,
    statusCode: 502,
    event: "issue_comment",
    installationId: INSTALLATION,
    ...rest,
  };
}

/** A delivery log served two entries at a time. */
function fakeLog(deliveries: GitHubDelivery[]) {
  const asked: string[] = [];
  const pages: (string | undefined)[] = [];
  const api: GitHubDeliveriesApi = {
    async list(cursor) {
      pages.push(cursor);
      const from = Number(cursor ?? 0);
      const next = from + 2;
      return {
        deliveries: deliveries.slice(from, next),
        cursor: next < deliveries.length ? String(next) : undefined,
      };
    },
    async redeliver(id) {
      asked.push(id);
    },
  };
  return { api, asked, pages };
}

function recovery(api: GitHubDeliveriesApi, received: readonly string[] = []) {
  return new MissedEventRecovery({
    api,
    appId: "42",
    now: () => NOW,
    log: silent,
    database: {
      withAdvisoryLock: (_key, operation) => operation(),
      findProviderEventReceiptByDeliveryId: async (id) => (received.includes(id) ? id : undefined),
    },
  });
}

describe("asking GitHub for missed webhooks", () => {
  it("asks only for events Hub never received", async () => {
    const log = fakeLog([
      attempt({ guid: "succeeded", statusCode: 200 }),
      attempt({ guid: "stored", hoursAgo: 2 }),
      attempt({ guid: "missed", hoursAgo: 3 }),
      attempt({ guid: "not-ours", hoursAgo: 4, event: "star" }),
      attempt({ guid: "in-flight", hoursAgo: 0 }),
    ]);

    await recovery(log.api, ["stored"]).pass();

    assert.deepEqual(log.asked, ["missed-3"]);
  });

  it("stops reading at the window and leaves older events alone", async () => {
    const log = fakeLog([
      attempt({ guid: "recent" }),
      // Its first attempt is older than the window, so only Hub's own request is left.
      attempt({ guid: "old-retried", hoursAgo: 2, redelivery: true }),
      attempt({ guid: "old", hoursAgo: 25 }),
      attempt({ guid: "older", hoursAgo: 26 }),
      attempt({ guid: "never-read", hoursAgo: 27 }),
    ]);

    await recovery(log.api).pass();

    assert.deepEqual(log.asked, ["recent-1"]);
    assert.deepEqual(log.pages, [undefined, "2"]);
  });

  it("asks for the newest fifty, oldest of them first, and at most two hundred a day", async () => {
    const log = fakeLog(
      Array.from({ length: 300 }, (_, n) => attempt({ guid: `e${n}`, hoursAgo: 1 + n / 100 })),
    );
    const missed = recovery(log.api);

    await missed.pass();
    assert.equal(log.asked.length, 50);
    assert.equal(log.asked[0]?.startsWith("e49-"), true);
    assert.equal(log.asked[49]?.startsWith("e0-"), true);

    for (let pass = 0; pass < 5; pass += 1) await missed.pass();
    assert.equal(log.asked.length, 200);
  });

  it("gives up after three attempts and says so for that installation only", async () => {
    const log = fakeLog([
      attempt({ guid: "stuck", hoursAgo: 1, redelivery: true }),
      attempt({ guid: "stuck", hoursAgo: 2, redelivery: true }),
      attempt({ guid: "stuck", hoursAgo: 3 }),
    ]);
    const missed = recovery(log.api);

    await missed.pass();

    assert.deepEqual(log.asked, []);
    assert.deepEqual(missed.note(new Set([INSTALLATION])), {
      recovered: 0,
      failed: 1,
      at: new Date(NOW).toISOString(),
    });
    assert.equal(missed.note(new Set([1])), undefined);
  });

  it("counts an event as recovered once it arrives", async () => {
    const deliveries = [attempt({ guid: "missed" })];
    const log = fakeLog(deliveries);
    const missed = recovery(log.api);
    await missed.pass();
    assert.equal(missed.note(new Set([INSTALLATION])), undefined);

    deliveries.unshift(attempt({ guid: "missed", redelivery: true, statusCode: 200 }));
    await missed.pass();

    assert.equal(missed.note(new Set([INSTALLATION]))?.recovered, 1);
  });

  it("logs an API error and tries again on the next pass", async () => {
    const log = fakeLog([attempt({ guid: "missed" })]);
    const warn = vi.fn();
    const list = vi
      .fn((cursor?: string) => log.api.list(cursor))
      .mockRejectedValueOnce(new Error("unavailable"));
    const missed = new MissedEventRecovery({
      api: { ...log.api, list },
      appId: "42",
      now: () => NOW,
      log: { info: () => undefined, warn },
      database: {
        withAdvisoryLock: (_key, operation) => operation(),
        findProviderEventReceiptByDeliveryId: async () => undefined,
      },
    });

    await missed.pass();
    await missed.pass();

    assert.equal(warn.mock.calls.length, 1);
    assert.deepEqual(log.asked, ["missed-1"]);
  });
});

describe("GitHub's delivery log", () => {
  it("keeps every digit of a delivery id and follows the cursor", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const requests: string[] = [];
    const api = createGitHubDeliveriesApi({
      appId: "42",
      privateKey: privateKey.export({ format: "pem", type: "pkcs8" }),
      fetch: async (input, init) => {
        const url = input instanceof Request ? input.url : input.toString();
        requests.push(`${init?.method ?? "GET"} ${url}`);
        const entry = `{"id":144115188075855871,"guid":"g","delivered_at":"2026-05-19T11:00:00Z","redelivery":false,"status_code":502,"event":"push","installation_id":4242}`;
        return new Response(init?.method === "POST" ? "{}" : `[${entry}]`, {
          status: init?.method === "POST" ? 202 : 200,
          headers: {
            link: '<https://api.github.com/app/hook/deliveries?per_page=100&cursor=v1_9>; rel="next"',
          },
        });
      },
    });

    const page = await api.list();
    await api.redeliver(page.deliveries[0]?.id ?? "");

    assert.equal(page.cursor, "v1_9");
    assert.equal(
      requests[1],
      "POST https://api.github.com/app/hook/deliveries/144115188075855871/attempts",
    );
  });
});

describe("a redelivered webhook", () => {
  it("starts one run for an event sent while Hub was away, however often it arrives", async () => {
    const connectionId = randomUUID();
    const database = await createTestDatabase({
      organizationIds: ["org"],
      githubConnections: [
        {
          id: connectionId,
          organizationId: "org",
          slug: "github",
          installationId: INSTALLATION,
          accountId: "fixture",
          accountLogin: "fixture",
          accountType: "Organization",
          status: "active",
          providerApplicationId: null,
        },
      ],
    });
    await enrollTestDaemon(database, "org");
    const yaml = `name: review
on:
  github.issue_comment: { filters: { from_users: ["octocat"] } }
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Review it
`;
    const compiled = compileTriggerDocument(yaml);
    const trigger = await database.saveOrganizationTrigger({
      organizationId: "org",
      name: "review",
      enabled: true,
      format: "single_run",
      yaml,
      normalizedConfiguration: {
        environments: [{ ...compiled.environment, daemonId: TEST_DAEMON_ID }],
        triggers: compiled.events,
      },
      contentHash: compiled.authoredHash,
      sourceKind: "manual",
      sourceEvidence: {},
      createdByUserId: null,
      routes: [
        {
          configuredEventName: "github.issue_comment",
          provider: "github",
          connectionId,
          resourceId: null,
        },
      ],
    });
    const secret = "test-redelivery-secret";
    const guid = randomUUID();
    const body = JSON.stringify({
      action: "created",
      installation: { id: INSTALLATION },
      repository: { id: 7, full_name: "acme/api" },
      issue: { number: 12, title: "Add limits", body: "", user: { login: "octocat" } },
      comment: { id: 123, body: "please review", user: { login: "octocat" } },
      sender: { login: "octocat" },
    });
    const source = createWebhookSource(secret, {
      accept: (input) => database.acceptGitHubEvent(input),
      applyLifecycle: async () => assert.fail("not a lifecycle event"),
    });
    const entitlements = new EntitlementsService(database, { seats: async () => 0 });
    await entitlements.stamp("org", UNLIMITED_TEMPLATE, { source: "provisioning", planId: null });
    const provider = createGitHubTriggerProvider({
      configurationStoreForProject: (projectId) =>
        new ProjectConfigurationStore(database, projectId),
      reactions: { createReaction: async () => null, deleteReaction: async () => undefined },
    });
    const { handler } = createDurableWorkflowHandler({
      database,
      entitlements,
      providers: [provider],
    });
    await source.start(handler);
    const send = () =>
      source.handle(
        new Request("https://hub.test/webhooks/github", {
          method: "POST",
          body,
          headers: {
            "x-github-event": "issue_comment",
            "x-github-delivery": guid,
            "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
          },
        }),
      );
    // GitHub recorded a failure, and Hub holds nothing.
    const log = fakeLog([attempt({ guid })]);
    const missed = new MissedEventRecovery({
      api: {
        ...log.api,
        async redeliver() {
          assert.equal((await send()).status, 200);
        },
      },
      appId: "42",
      now: () => NOW,
      log: silent,
      database,
    });

    await missed.pass();
    await missed.pass();
    await send();

    const runs = await database.listTriggerRunsForProject(trigger.runtimeProjectId, 10);
    assert.equal(runs.length, 1);
    await source.stop();
  });
});
