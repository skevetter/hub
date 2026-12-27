import { SlackPickerService } from "./slack/picker-service.js";
import type { SlackPickerChoices } from "./slack/picker-types.js";
import assert from "node:assert/strict";
import { dump } from "js-yaml";
import { describe, it, vi } from "vitest";
import type { AuthServer } from "../auth/server.js";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { acceptingAgentValidator } from "../test-utils/agent-validator.js";
import {
  enrollTestDaemon,
  TEST_DAEMON_ID,
  TEST_DAEMON_SLUG,
} from "../test-utils/project-configuration.js";
import type { GitHubNotificationStore } from "./github-notifications/index.js";
import { readRunProgressSettings } from "../run-progress/settings.js";
import { ProjectCommandError } from "../projects/command-error.js";
import { TriggerDashboard } from "./dashboard.js";
import { OrganizationTriggerStore } from "./store.js";

describe("Slack picker access", () => {
  it("denies viewers before installation lookup, cache access, or fetch", async () => {
    const database = await createTestDatabase({ memberships: [{ ...MEMBERSHIP, role: "member" }] });
    const lookup = vi.spyOn(database, "findSlackConnectionByIdForOrganization");
    const cache = vi.spyOn(SlackPickerService.prototype, "choices");
    const fetcher = vi.spyOn(globalThis, "fetch");
    try {
      const dashboard = new TriggerDashboard(database, accountAuth(), acceptingAgentValidator());
      await assert.rejects(
        dashboard.slackPickerChoices(new Request("https://hub.test"), "acme", "connection"),
        (error) => error instanceof ProjectCommandError && error.code === "forbidden",
      );
      assert.equal(lookup.mock.calls.length, 0);
      assert.equal(cache.mock.calls.length, 0);
      assert.equal(fetcher.mock.calls.length, 0);
    } finally {
      cache.mockRestore();
      fetcher.mockRestore();
    }
  });

  it("gives an owner choices only for a connection in their own organization", async () => {
    const otherOrganization = {
      ...MEMBERSHIP,
      organizationId: "org-2",
      organizationName: "Other",
      organizationSlug: "other",
      membershipId: "membership-2",
      role: "member",
    } as const;
    const database = await createTestDatabase({
      memberships: [MEMBERSHIP, otherOrganization],
      slackConnections: [
        slackConnection("4b0e537b-96fc-408d-b25e-7fb0c1638205", "org-1", "T-OWN"),
        slackConnection("7e3186ae-c920-43b1-9581-a2e3f496b528", "org-2", "T-FOREIGN"),
      ],
    });
    const sentinel: SlackPickerChoices = {
      workspace: { id: "T-OWN", name: "T-OWN" },
      channels: [],
      availability: "available",
      publicChannels: true,
      privateChannels: false,
      partial: false,
    };
    const choices = vi.spyOn(SlackPickerService.prototype, "choices").mockResolvedValue(sentinel);
    try {
      // The session's active organization is one where the caller is only a member: the lookup
      // must follow the route organization that the role check used.
      const auth = accountAuth("org-2");
      const dashboard = new TriggerDashboard(database, auth, acceptingAgentValidator());
      const request = new Request("https://hub.test");
      assert.equal(
        await dashboard.slackPickerChoices(request, "acme", "4b0e537b-96fc-408d-b25e-7fb0c1638205"),
        sentinel,
      );
      assert.deepEqual(
        choices.mock.calls.map(([connection]) => connection.id),
        ["4b0e537b-96fc-408d-b25e-7fb0c1638205"],
      );
      for (const connectionId of [
        "7e3186ae-c920-43b1-9581-a2e3f496b528",
        "8f4297bf-da54-42c2-a692-b3f4e507c639",
      ]) {
        assert.equal(await dashboard.slackPickerChoices(request, "acme", connectionId), null);
      }
      assert.equal(choices.mock.calls.length, 1);
    } finally {
      choices.mockRestore();
    }
  });
});

function slackConnection(id: string, organizationId: string, teamId: string) {
  return {
    id,
    organizationId,
    slug: id,
    teamId,
    teamName: teamId,
    botUserId: "bot",
    botAccessToken: "test-token",
    scopes: ["channels:read"],
    providerApplicationId: null,
  };
}

describe("trigger dashboard read model", () => {
  it("reports whether the daemon has granted workspace management when opening a new trigger", async () => {
    const database = await createTestDatabase({ memberships: [MEMBERSHIP] });
    await enrollTestDaemon(database, "org-1");
    const dashboard = new TriggerDashboard(database, accountAuth(), acceptingAgentValidator());

    const before = await dashboard.editorSnapshot(request(), "acme", "new");
    assert.equal(
      before.daemons.find(({ id }) => id === TEST_DAEMON_ID)?.canManageWorkspaces,
      false,
    );

    await database.setDaemonPermissions(TEST_DAEMON_ID, ["hub.execute", "workspace.manage"]);

    const after = await dashboard.editorSnapshot(request(), "acme", "new");
    assert.equal(after.daemons.find(({ id }) => id === TEST_DAEMON_ID)?.canManageWorkspaces, true);
  });

  it.each([
    ["script", true],
    ["multi", true],
    ["agent", false],
  ] as const)("reports script steps for a saved %s trigger", async (kind, expected) => {
    const database = await createTestDatabase({ memberships: [MEMBERSHIP] });
    await enrollTestDaemon(database, "org-1");
    const validator = acceptingAgentValidator();
    const store = new OrganizationTriggerStore(database, "org-1", validator);
    await store.save({ yaml: SAVED_YAML[kind], userId: "user-1" });
    const snapshot = await new TriggerDashboard(database, accountAuth(), validator).snapshot(
      request(),
      "acme",
    );
    assert.deepEqual(
      {
        manual: snapshot.triggers[0]?.manual,
        noCallers: snapshot.triggers[0]?.noCallers,
        runsScript: snapshot.triggers[0]?.runsScript,
      },
      { manual: true, noCallers: false, runsScript: expected },
    );
  });

  it.each([
    ["single_run", "invalid", { manual: false, noCallers: false, runsScript: false }],
    ["legacy_multistep", "script", { manual: true, noCallers: false, runsScript: true }],
    ["legacy_multistep", "agent", { manual: true, noCallers: false, runsScript: false }],
    ["legacy_multistep", "invalid", { manual: false, noCallers: false, runsScript: false }],
    ["legacy_multistep", "ordinary", { manual: false, noCallers: false, runsScript: false }],
  ] as const)(
    "reads facts from a stored %s revision that is %s",
    async (format, kind, expected) => {
      const database = await createTestDatabase({ memberships: [MEMBERSHIP] });
      await enrollTestDaemon(database, "org-1");
      const validator = acceptingAgentValidator();
      const store = new OrganizationTriggerStore(database, "org-1", validator);
      const trigger = await store.save({ yaml: triggerYaml, userId: "user-1" });
      const revision = await store.activeRevision(trigger);
      const legacy = (stepKind: string) =>
        dump({
          name: "manual-task",
          legacy_multistep: {
            trigger: {
              on: "manual.run",
              filters: { from_users: ["alice"] },
              steps: [{ id: "work", kind: stepKind }],
            },
            environments: [],
          },
        });
      const yaml = {
        ordinary: SAVED_YAML.agent,
        agent: legacy("agent"),
        invalid: "invalid: [",
        script: legacy("script"),
      }[kind];
      const list = vi
        .spyOn(OrganizationTriggerStore.prototype, "list")
        .mockResolvedValue([{ ...trigger, format }]);
      const active = vi
        .spyOn(OrganizationTriggerStore.prototype, "activeRevision")
        .mockResolvedValue({ ...revision, yaml });
      try {
        const dashboard = new TriggerDashboard(database, accountAuth(), validator);
        const snapshot = await dashboard.snapshot(request(), "acme");
        assert.deepEqual(
          {
            manual: snapshot.triggers[0]?.manual,
            noCallers: snapshot.triggers[0]?.noCallers,
            runsScript: snapshot.triggers[0]?.runsScript,
          },
          expected,
        );
      } finally {
        list.mockRestore();
        active.mockRestore();
      }
    },
  );

  it("reads run summaries only for the visible filtered trigger page", async () => {
    const database = await createTestDatabase({ memberships: [MEMBERSHIP] });
    await enrollTestDaemon(database, "org-1");
    const validator = acceptingAgentValidator();
    const store = new OrganizationTriggerStore(database, "org-1", validator);
    const dashboard = new TriggerDashboard(database, accountAuth(), validator);
    const request = new Request("https://hub.test/o/acme/triggers");
    for (let index = 19; index >= 0; index -= 1) {
      const name = `manual-task-${String(index).padStart(2, "0")}`;
      await store.save({ yaml: triggerYaml.replace("manual-task", name), userId: "user-1" });
    }
    const runs = vi.spyOn(database, "listProjectActivityRuns");
    const filters = { q: "task", provider: "webhook" } as const;
    const first = await dashboard.triggerPage(request, "acme", filters);
    assert.equal(first.triggers.length, 15);
    assert.equal(first.triggers[0]?.name, "manual-task-00");
    assert.equal(runs.mock.calls.length, 15);
    assert.ok(first.nextCursor);
    const second = await dashboard.triggerPage(request, "acme", {
      ...filters,
      cursor: first.nextCursor,
    });
    assert.equal(second.triggers.length, 5);
    assert.equal(second.triggers[0]?.name, "manual-task-15");
    assert.equal(runs.mock.calls.length, 20);
    const stale = await dashboard.triggerPage(request, "acme", {
      ...filters,
      state: "enabled",
      cursor: first.nextCursor,
    });
    assert.deepEqual(
      stale.triggers.map(({ id }) => id),
      first.triggers.map(({ id }) => id),
    );
    assert.equal(stale.previousCursor, null);
    const [trigger] = first.triggers;
    assert.ok(trigger);
    runs.mockClear();
    const editor = await dashboard.editorSnapshot(request, "acme", trigger.id);
    assert.deepEqual(
      editor.triggers.map(({ id }) => id),
      [trigger.id],
    );
    assert.equal(runs.mock.calls.length, 0);
    assert.equal((await dashboard.snapshot(request, "acme")).triggers.length, 20);
  });
  it.each([undefined, "false", "true"])(
    "exposes the configured progress message switch (%s)",
    async (flag) => {
      const database = await createTestDatabase({ memberships: [MEMBERSHIP] });
      const dashboard = new TriggerDashboard(database, accountAuth(), acceptingAgentValidator(), {
        runProgress: readRunProgressSettings({
          PASEO_HUB_RUN_TIMELINE: "true",
          PASEO_HUB_PROGRESS_MESSAGES: flag,
        }),
      });
      const request = new Request("https://hub.test/o/acme/triggers");

      assert.equal(
        (await dashboard.snapshot(request, "acme")).progressMessagesEnabled,
        flag === "true",
      );
    },
  );

  it("describes the provider and latest run on the organization trigger list", async () => {
    const database = await createTestDatabase({
      memberships: [
        {
          userId: "user-1",
          organizationId: "org-1",
          organizationName: "Acme",
          organizationSlug: "acme",
          membershipId: "membership-1",
          role: "owner",
        },
      ],
    });
    await enrollTestDaemon(database, "org-1");
    const trigger = await new OrganizationTriggerStore(
      database,
      "org-1",
      acceptingAgentValidator(),
    ).save({
      yaml: triggerYaml,
      userId: "user-1",
    });
    const dashboard = new TriggerDashboard(database, accountAuth(), acceptingAgentValidator());
    const request = new Request("https://hub.test/o/acme/triggers");

    const before = await dashboard.snapshot(request, "acme");
    assert.equal(before.triggers[0]?.provider, "manual");
    assert.equal(before.triggers[0]?.event, "manual.run");
    assert.equal(before.triggers[0]?.lastTriggered, null);

    const revision = await database.findActiveProjectConfiguration(trigger.runtimeProjectId);
    assert.ok(revision);
    const receivedAt = new Date("2026-08-30T09:30:00.000Z");
    const receipt = await database.persistManualEvent({
      organizationId: "org-1",
      projectId: trigger.runtimeProjectId,
      deliveryId: "dashboard-manual-run",
      source: "manual.run",
      payload: {},
      receivedAt,
    });
    assert.equal(receipt.status, "accepted");
    if (receipt.status !== "accepted") return;
    await database.createAcceptedTriggerRun({
      organizationId: "org-1",
      projectId: trigger.runtimeProjectId,
      configurationRevisionId: revision.id,
      providerEventReceiptId: receipt.event.providerEventReceiptId,
      configuredTriggerName: "manual-task",
      prompt: "run it",
      inputs: {},
      triggerContext: {},
      outputContext: {},
      deadlineAt: new Date("2026-08-30T10:30:00.000Z"),
      stepIds: ["run"],
    });

    const after = await dashboard.snapshot(request, "acme");
    assert.deepEqual(after.triggers[0]?.lastTriggered, {
      status: "running",
      receivedAt: receivedAt.toISOString(),
    });
    // The run is months old, so the 24 hour summary is empty.
    assert.deepEqual(after.triggers[0]?.recentRuns, { total: 0, succeeded: 0, failed: 0 });
    assert.equal(
      "webhookSummary" in (await dashboard.activityPage(request, "acme", {})).activity[0]!,
      false,
    );
  });

  it("summarizes the trigger's runs from the last 24 hours, one failure among many", async () => {
    const database = await createTestDatabase({ memberships: [MEMBERSHIP] });
    await enrollTestDaemon(database, "org-1");
    const trigger = await new OrganizationTriggerStore(
      database,
      "org-1",
      acceptingAgentValidator(),
    ).save({ yaml: triggerYaml, userId: "user-1" });
    const revision = await database.findActiveProjectConfiguration(trigger.runtimeProjectId);
    assert.ok(revision);
    const outcomes = [
      // Newest first: the latest run failed, but only 2 of the 12 in the window did.
      { hoursAgo: 1, outcome: "failed" },
      { hoursAgo: 2, outcome: "succeeded" },
      { hoursAgo: 3, outcome: "succeeded" },
      { hoursAgo: 4, outcome: "failed" },
      ...Array.from({ length: 8 }, (_, index) => ({ hoursAgo: 5 + index, outcome: "succeeded" })),
      { hoursAgo: 30, outcome: "failed" },
    ];
    for (const [index, { hoursAgo, outcome }] of outcomes.entries()) {
      const receipt = await database.persistManualEvent({
        organizationId: "org-1",
        projectId: trigger.runtimeProjectId,
        deliveryId: `summary-${String(index)}`,
        source: "manual.run",
        payload: {},
        receivedAt: new Date(NOW.getTime() - hoursAgo * 3_600_000),
      });
      assert.equal(receipt.status, "accepted");
      if (receipt.status !== "accepted") return;
      const { run } = await database.createAcceptedTriggerRun({
        organizationId: "org-1",
        projectId: trigger.runtimeProjectId,
        configurationRevisionId: revision.id,
        providerEventReceiptId: receipt.event.providerEventReceiptId,
        configuredTriggerName: "manual-task",
        prompt: "run it",
        inputs: {},
        triggerContext: {},
        outputContext: {},
        deadlineAt: new Date(NOW.getTime() + 3_600_000),
        stepIds: ["run"],
      });
      if (outcome === "failed") await database.failWorkflowRun(run.id, "failed", "boom");
      else await database.succeedTriggerRun(run.id);
    }
    const dashboard = new TriggerDashboard(database, accountAuth(), acceptingAgentValidator(), {
      now: () => NOW,
    });
    const view = (await dashboard.snapshot(request(), "acme")).triggers[0];
    assert.equal(view?.lastTriggered?.status, "failed");
    assert.equal(
      view?.lastTriggered?.receivedAt,
      new Date(NOW.getTime() - 3_600_000).toISOString(),
    );
    assert.deepEqual(view?.recentRuns, { total: 12, succeeded: 10, failed: 2 });
  });

  it("exposes a bounded webhook summary from the receipt actor only within its organization", async () => {
    const database = await createTestDatabase({
      memberships: [
        MEMBERSHIP,
        {
          ...MEMBERSHIP,
          organizationId: "org-2",
          organizationSlug: "other",
          organizationName: "Other",
          membershipId: "membership-2",
        },
      ],
    });
    await enrollTestDaemon(database, "org-1");
    const trigger = await new OrganizationTriggerStore(
      database,
      "org-1",
      acceptingAgentValidator(),
    ).save({ yaml: triggerYaml, userId: "user-1" });
    const revision = await database.findActiveProjectConfiguration(trigger.runtimeProjectId);
    assert.ok(revision);
    const prompt = `${"x".repeat(120)}private tail`;
    const receipt = await database.persistManualEvent({
      organizationId: "org-1",
      projectId: trigger.runtimeProjectId,
      deliveryId: "webhook-summary",
      source: "webhook.received",
      payload: {
        actor: "ci-partner",
        trigger: "manual-task",
        input: prompt,
        data: { internal: "raw-payload-only" },
      },
      receivedAt: NOW,
    });
    assert.equal(receipt.status, "accepted");
    if (receipt.status !== "accepted") throw new Error("webhook receipt was not accepted");
    await database.createAcceptedTriggerRun({
      organizationId: "org-1",
      projectId: trigger.runtimeProjectId,
      configurationRevisionId: revision.id,
      providerEventReceiptId: receipt.event.providerEventReceiptId,
      configuredTriggerName: "manual-task",
      prompt,
      inputs: {},
      triggerContext: {},
      outputContext: {},
      deadlineAt: new Date(NOW.getTime() + 3_600_000),
      stepIds: [],
    });
    const dashboard = new TriggerDashboard(database, accountAuth(), acceptingAgentValidator(), {
      now: () => NOW,
    });
    const page = await dashboard.activityPage(request(), "acme", {});
    const activity = page.activity[0];
    assert.ok(activity);
    assert.equal(activity.provider, "manual");
    assert.equal(activity.source, "webhook.received");
    assert.equal(activity.webhookSummary?.headline, "Webhook from ci-partner");
    assert.equal(activity.webhookSummary?.triggerName, "manual-task");
    assert.equal(activity.webhookSummary?.prompt?.length, 120);
    assert.equal(JSON.stringify(activity).includes("private tail"), false);
    assert.equal(JSON.stringify(activity).includes("raw-payload-only"), false);
    assert.equal("rawPayload" in activity, false);
    assert.deepEqual(
      (await dashboard.activityPage(request(), "acme", { provider: "webhook" })).activity,
      [activity],
    );
    assert.deepEqual(
      (await dashboard.activityPage(request(), "acme", { provider: "manual" })).activity,
      [],
    );
    assert.deepEqual((await dashboard.activityPage(request(), "other", {})).activity, []);
  });
});

const NOW = new Date("2026-11-14T12:00:00.000Z");
const MEMBERSHIP = {
  userId: "user-1",
  organizationId: "org-1",
  organizationName: "Acme",
  organizationSlug: "acme",
  membershipId: "membership-1",
  role: "owner",
} as const;

const notificationYaml = (enabled: boolean) => `name: review-requests
enabled: ${String(enabled)}
on:
  github.notification:
    filters:
      repo: acme/webapp
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Review it
`;

/** A store that reports a fixed status and records what the dashboard asked it to count. */
function statusStore(
  status: Partial<Awaited<ReturnType<GitHubNotificationStore["readStatus"]>>>,
  delivered = 0,
) {
  const counted: { organizationId: string; since: Date }[] = [];
  const store: GitHubNotificationStore = {
    exclusive: (operation) => operation(),
    readCursor: async () => undefined,
    saveCursor: async () => {},
    deliver: async () => ({ started: 0, deferred: false }),
    recordSuccess: async () => {},
    recordFailure: async () => {},
    readStatus: async () => ({
      lastSuccessAt: null,
      lastError: null,
      lastErrorAt: null,
      nextPollAt: null,
      ...status,
    }),
    countDelivered: async (organizationId, since) => {
      counted.push({ organizationId, since });
      return delivered;
    },
  };
  return { store, counted };
}

async function notificationDashboard(options: {
  store?: GitHubNotificationStore;
  triggerEnabled?: boolean | undefined;
  enabled?: boolean;
}) {
  const database = await createTestDatabase({
    memberships: [MEMBERSHIP],
    ...(options.store === undefined ? {} : { githubNotifications: options.store }),
  });
  await enrollTestDaemon(database, "org-1");
  if (options.triggerEnabled !== undefined) {
    await new OrganizationTriggerStore(database, "org-1", acceptingAgentValidator()).save({
      yaml: notificationYaml(options.triggerEnabled),
      userId: "user-1",
    });
  }
  return new TriggerDashboard(database, accountAuth(), acceptingAgentValidator(), {
    githubNotificationsEnabled: options.enabled ?? true,
    githubNotificationsPollSeconds: 60,
    now: () => NOW,
  });
}

const request = () => new Request("https://hub.test/o/acme/triggers");

describe("trigger dashboard notification status", () => {
  it("is absent without a github.notification trigger", async () => {
    const dashboard = await notificationDashboard({ store: statusStore({}).store });
    assert.equal("notifications" in (await dashboard.snapshot(request(), "acme")), false);
  });

  it("is present for an enabled or a disabled github.notification trigger", async () => {
    for (const triggerEnabled of [true, false]) {
      const dashboard = await notificationDashboard({
        store: statusStore({}).store,
        triggerEnabled,
      });
      const snapshot = await dashboard.snapshot(request(), "acme");
      assert.equal(snapshot.triggers[0]?.event, "github.notification");
      assert.equal(snapshot.notifications?.state, "starting");
    }
  });

  it("reports a healthy poll with its times and the 24 hour count", async () => {
    const lastSuccessAt = new Date(NOW.getTime() - 30_000);
    const nextPollAt = new Date(NOW.getTime() + 30_000);
    const { store, counted } = statusStore({ lastSuccessAt, nextPollAt }, 7);
    const dashboard = await notificationDashboard({ store, triggerEnabled: true });
    const { notifications } = await dashboard.snapshot(request(), "acme");
    assert.deepEqual(notifications, {
      state: "polling",
      lastSuccessAt: lastSuccessAt.toISOString(),
      nextPollAt: nextPollAt.toISOString(),
      lastError: null,
      delivered24h: 7,
      pollIntervalSeconds: 60,
      tokenConfigured: true,
    });
    assert.deepEqual(counted, [
      { organizationId: "org-1", since: new Date("2026-11-13T12:00:00.000Z") },
    ]);
  });

  it("is off when no token is configured, whatever the stored status says", async () => {
    const { store } = statusStore({ lastSuccessAt: new Date(NOW.getTime() - 1000) });
    const dashboard = await notificationDashboard({ store, triggerEnabled: true, enabled: false });
    assert.equal((await dashboard.snapshot(request(), "acme")).notifications?.state, "off");
  });

  it("reports an error that is newer than the last success", async () => {
    const { store } = statusStore({
      lastSuccessAt: new Date(NOW.getTime() - 120_000),
      lastError: "GitHub notifications returned 401: Bad credentials",
      lastErrorAt: new Date(NOW.getTime() - 60_000),
      nextPollAt: new Date(NOW.getTime() + 60_000),
    });
    const dashboard = await notificationDashboard({ store, triggerEnabled: true });
    const { notifications } = await dashboard.snapshot(request(), "acme");
    assert.equal(notifications?.state, "error");
    assert.equal(notifications?.lastError, "GitHub notifications returned 401: Bad credentials");
  });

  it("reports a poll that is long overdue as stalled", async () => {
    const { store } = statusStore({
      lastSuccessAt: new Date(NOW.getTime() - 3_600_000),
      nextPollAt: new Date(NOW.getTime() - 3_540_000),
    });
    const dashboard = await notificationDashboard({ store, triggerEnabled: true });
    assert.equal((await dashboard.snapshot(request(), "acme")).notifications?.state, "stalled");
  });

  it("works on the in-memory store before any poll", async () => {
    const dashboard = await notificationDashboard({ triggerEnabled: true });
    assert.deepEqual((await dashboard.snapshot(request(), "acme")).notifications, {
      state: "starting",
      lastSuccessAt: null,
      nextPollAt: null,
      lastError: null,
      delivered24h: 0,
      pollIntervalSeconds: 60,
      tokenConfigured: true,
    });
  });

  it("reports no interval and no token when polling is off", async () => {
    const dashboard = await notificationDashboard({
      store: statusStore({}).store,
      triggerEnabled: true,
      enabled: false,
    });
    const { notifications } = await dashboard.snapshot(request(), "acme");
    assert.equal(notifications?.pollIntervalSeconds, null);
    assert.equal(notifications?.tokenConfigured, false);
  });
});

describe("in-memory notification store", () => {
  it("stores a failure, clears it on success, and counts only notification receipts", async () => {
    const database = await createTestDatabase({ memberships: [MEMBERSHIP] });
    // The first poll writes the cursor row that the status updates change.
    await testDatabaseRuntime(database).query(
      "insert into github_notification_cursors (source, since, next_poll_at, updated_at) values ('notifications', now(), '2026-11-14T10:05:00Z', now())",
    );
    const store = database.githubNotifications;
    const t1 = new Date("2026-11-14T10:00:00Z");
    const t2 = new Date("2026-11-14T10:01:00Z");
    const t3 = new Date("2026-11-14T10:02:00Z");
    await store.recordSuccess(t1);
    await store.recordFailure(t2, "GitHub notifications returned 401");
    assert.deepEqual(await store.readStatus(), {
      lastSuccessAt: t1,
      lastError: "GitHub notifications returned 401",
      lastErrorAt: t2,
      nextPollAt: new Date("2026-11-14T10:05:00Z"),
    });
    await store.recordSuccess(t3);
    assert.deepEqual(await store.readStatus(), {
      lastSuccessAt: t3,
      lastError: null,
      lastErrorAt: t2,
      nextPollAt: new Date("2026-11-14T10:05:00Z"),
    });
    assert.equal(database.githubNotifications, store);
    assert.equal(await store.countDelivered("org-1", new Date(0)), 0);
  });
});

const triggerYaml = `name: manual-task
enabled: true
on:
  manual.run: {}
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Handle it
`;

const NAMED_MANUAL = "on:\n  manual.run:\n    filters: { from_users: [alice] }\n";
const SAVED_YAML = {
  agent: triggerYaml,
  script: `name: manual-task
enabled: true
${NAMED_MANUAL}run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  script: echo ok
`,
  multi: `name: manual-task
enabled: true
${NAMED_MANUAL}target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
steps:
  - id: build
    script: echo ok
  - id: review
    agent: { provider: codex, mode: full-access }
    prompt: Review
`,
} as const;

function accountAuth(activeOrganizationId = "org-1"): AuthServer {
  return {
    handle: () => Promise.resolve(new Response()),
    resources: () => Promise.reject(new Error("unused")),
    resolveOrganizationAccess: () => Promise.reject(new Error("unused")),
    resolveAccount: () =>
      Promise.resolve({
        session: { id: "session-1", activeOrganizationId },
        account: { id: "user-1", name: "User", email: "user@example.test" },
        isInstanceOperator: false,
      }),
    rejectCookieMutation: () => undefined,
    close: () => Promise.resolve(),
  };
}

describe("trigger steps read", () => {
  const stepsRequest = new Request("https://hub.test/o/acme/triggers");
  async function setup() {
    const database = await createTestDatabase({
      memberships: [
        MEMBERSHIP,
        {
          ...MEMBERSHIP,
          organizationId: "org-2",
          organizationSlug: "other",
          membershipId: "membership-2",
        },
      ],
    });
    await enrollTestDaemon(database, "org-1");
    const validator = acceptingAgentValidator();
    const trigger = await new OrganizationTriggerStore(database, "org-1", validator).save({
      yaml: stepsYaml,
      userId: "user-1",
    });
    return {
      dashboard: new TriggerDashboard(database, accountAuth(), validator),
      trigger,
    };
  }

  it("returns the normalized steps of a trigger in the organization", async () => {
    const { dashboard, trigger } = await setup();
    const view = await dashboard.triggerSteps(stepsRequest, "acme", trigger.id);
    assert.equal(view?.status, "ready");
    assert.deepEqual(view?.status === "ready" ? view.steps.map(({ id, kind }) => [id, kind]) : [], [
      ["plan", "agent"],
      ["build", "agent"],
      ["check", "script"],
    ]);
  });

  it("finds nothing for a trigger of another organization or an invalid id", async () => {
    const { dashboard, trigger } = await setup();
    assert.equal(await dashboard.triggerSteps(stepsRequest, "other", trigger.id), null);
    assert.equal(await dashboard.triggerSteps(stepsRequest, "acme", "not-an-id"), null);
    assert.equal(
      await dashboard.triggerSteps(stepsRequest, "acme", "00000000-0000-4000-8000-000000000000"),
      null,
    );
  });

  it("refuses a caller with no membership in the organization", async () => {
    const { dashboard, trigger } = await setup();
    await assert.rejects(dashboard.triggerSteps(stepsRequest, "unknown", trigger.id));
  });
});

const stepsYaml = `name: three-steps
enabled: true
on:
  manual.run:
    filters: { from_users: [user-1] }
target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
steps:
  - id: plan
    agent: { provider: codex, mode: full-access }
    prompt: Plan it
    output:
      schema:
        type: object
        properties: { ready: { type: boolean } }
        required: [ready]
  - id: build
    if: steps.plan.outputs.ready
    agent: { provider: codex, mode: full-access }
    prompt: Build it
  - id: check
    script: npm test
`;
