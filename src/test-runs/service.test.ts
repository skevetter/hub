import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { ProjectConfigurationStore } from "../configuration/store.js";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import type { Database } from "../db/types.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import {
  enrollTestDaemon,
  TEST_DAEMON_ID,
  TEST_DAEMON_SLUG,
} from "../test-utils/project-configuration.js";
import { activityRunDetailView } from "../projects/activity-run-view.js";
import { compileTriggerDocument } from "../triggers/configuration/index.js";
import { createGitHubTriggerProvider } from "../triggers/github/provider.js";
import { createDurableWorkflowHandler } from "../workflows/engine.js";
import { createEngineTestRuns, type TestActor } from "./service.js";

const ORG = "org-test-runs";
const INSTALLATION = 4242;
const CONNECTION = randomUUID();

interface Document {
  from?: string;
  enabled?: boolean;
  on?: string;
  limits?: string;
}

function yaml(document: Document = {}) {
  const { from = "octocat", enabled = true, on = "github.issue_comment", limits } = document;
  return `name: review
enabled: ${String(enabled)}
${limits === undefined ? "" : `limits: ${limits}\n`}on:
  ${on}: { filters: { from_users: ["${from}"] } }
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Review it
  outputs:
    github.reply: { max: 1 }
`;
}

function commentEvent(body: string) {
  return {
    id: randomUUID(),
    type: "issue_comment",
    repo: "acme/api",
    repositoryId: 7,
    installationId: INSTALLATION,
    createdAt: "2026-05-19T00:00:00.000Z",
    payload: {
      issue: { number: 12, title: "Add limits", body: "", user: { login: "octocat" } },
      comment: { id: 123, body, user: { login: "octocat" } },
      sender: { login: "octocat" },
    },
  };
}

async function testMark(database: Database, runId: string) {
  const activity = await database.findOrganizationActivityRun(ORG, runId);
  assert.ok(activity);
  return activityRunDetailView(activity, []).run.test;
}

async function world() {
  const database = await createTestDatabase({
    organizationIds: [ORG],
    githubConnections: [
      {
        id: CONNECTION,
        organizationId: ORG,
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
  await enrollTestDaemon(database, ORG);
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });
  await entitlements.stamp(ORG, UNLIMITED_TEMPLATE, { source: "provisioning", planId: null });

  async function save(document: Document = {}, triggerId?: string) {
    const source = yaml(document);
    const compiled = compileTriggerDocument(source);
    const enabled = document.enabled ?? true;
    const environment = { ...compiled.environment, daemonId: TEST_DAEMON_ID };
    return database.saveOrganizationTrigger({
      organizationId: ORG,
      ...(triggerId === undefined ? {} : { triggerId }),
      name: "review",
      enabled,
      format: "single_run",
      yaml: source,
      normalizedConfiguration: { environments: [environment], triggers: compiled.events },
      contentHash: compiled.authoredHash,
      sourceKind: "manual",
      sourceEvidence: {},
      createdByUserId: null,
      routes: enabled
        ? [
            {
              configuredEventName: "github.issue_comment",
              provider: "github",
              connectionId: CONNECTION,
              resourceId: null,
            },
          ]
        : [],
    });
  }

  const trigger = await save();
  async function receive(body: string) {
    const accepted = await database.acceptGitHubEvent({
      installationId: INSTALLATION,
      deliveryId: randomUUID(),
      source: "github.issue_comment",
      payload: commentEvent(body),
      receivedAt: new Date(),
    });
    assert.equal(accepted.status, "accepted");
    const [event] = accepted.events;
    assert.ok(event);
    return event.providerEventReceiptId;
  }
  const receiptId = await receive("please review\nand be quick");

  const provider = createGitHubTriggerProvider({
    configurationStoreForProject: (projectId) => new ProjectConfigurationStore(database, projectId),
    reactions: {
      createReaction: () => assert.fail("a test must not react"),
      deleteReaction: () => assert.fail("a test must not react"),
    },
  });
  const { engine } = createDurableWorkflowHandler({
    database,
    entitlements,
    providers: [provider],
  });
  const testRuns = createEngineTestRuns(database, engine);
  assert.ok(testRuns);

  async function start(requestKey: string, options: { postReplies?: boolean; id?: string } = {}) {
    assert.ok(testRuns);
    return testRuns.start(admin, "review", {
      receiptId: options.id ?? receiptId,
      postReplies: options.postReplies ?? false,
      requestKey,
    });
  }
  async function started(requestKey: string, options: { postReplies?: boolean } = {}) {
    const result = await start(requestKey, options);
    assert.ok(result.status === "started", JSON.stringify(result));
    const run = await database.findTriggerRunForOrganization(ORG, result.runId);
    assert.ok(run);
    return run;
  }
  async function listed() {
    assert.ok(testRuns);
    const list = await testRuns.events(admin, "review");
    assert.ok(list.status === "events", JSON.stringify(list));
    return list.events;
  }
  return { database, testRuns, trigger, receiptId, save, receive, start, started, listed };
}

const admin: TestActor = { organizationId: ORG, manager: true, canRead: () => true };

describe("testing a trigger with a past event", () => {
  it("names the filter for each event the trigger's current version turns away", async () => {
    const { testRuns, trigger, save, listed } = await world();
    const turnedAway = async () => {
      const list = await testRuns.turnedAway(admin, "review");
      assert.ok(list.status === "events", JSON.stringify(list));
      return list.events.map(({ filteredBecause }) => filteredBecause);
    };
    assert.deepEqual(await turnedAway(), []);

    await save({ from: "hubot" }, trigger.id);
    const reason = "Sender octocat is not an allowed user";
    assert.deepEqual(await turnedAway(), [reason]);
    assert.equal((await listed())[0]?.filteredBecause, reason);
    assert.deepEqual(await testRuns.turnedAway({ ...admin, manager: false }, "review"), {
      status: "refused",
      reason: "not_allowed",
    });
  });

  it("lists the event, and starts one held run for a repeated request", async () => {
    const { database, listed, started, receiptId } = await world();
    const [event, ...others] = await listed();
    assert.deepEqual(others, []);
    assert.equal(event?.receiptId, receiptId);
    assert.equal(event.about, "Issue comment, acme/api#12: please review");
    assert.equal(event.filteredBecause, undefined);

    const run = await started("one");
    assert.equal(run.status, "running");
    assert.equal(run.conversation, null);
    assert.equal(await database.heldReplies.holds(ORG, run.id), true);
    assert.equal((await started("one")).id, run.id);
    assert.notEqual((await started("two")).id, run.id);
    // The copies a test makes are not events to test with.
    assert.equal((await listed()).length, 1);
    assert.deepEqual(await testMark(database, run.id), { held: true });
  });

  it("holds nothing when replies are asked for", async () => {
    const { database, started } = await world();
    const run = await started("one", { postReplies: true });
    assert.equal(await database.heldReplies.holds(ORG, run.id), false);
    assert.ok(run.conversation);
    assert.deepEqual(await testMark(database, run.id), { held: false });
  });

  it("tests a trigger that is off, and leaves it off", async () => {
    const { database, save, trigger, listed, started } = await world();
    await save({ enabled: false }, trigger.id);
    assert.equal((await listed()).length, 1);
    assert.equal((await started("one")).status, "running");
    const [stored] = await database.listOrganizationTriggers(ORG);
    assert.equal(stored?.enabled, false);
  });

  it("says why the filters would drop an event, and runs it anyway", async () => {
    const { save, trigger, listed, started } = await world();
    await save({ from: "someone-else" }, trigger.id);
    const [event] = await listed();
    assert.ok(event?.filteredBecause);
    assert.equal((await started("one")).status, "running");
  });

  it("finds an older event behind more than a page of other kinds", async () => {
    const { database, listed, receiptId } = await world();
    for (let index = 0; index < 120; index += 1) {
      const accepted = await database.acceptGitHubEvent({
        installationId: INSTALLATION,
        deliveryId: randomUUID(),
        source: "github.push",
        payload: { ...commentEvent("noise"), type: "push", payload: { ref: "refs/heads/main" } },
        receivedAt: new Date(),
      });
      assert.equal(accepted.status, "accepted");
    }
    assert.deepEqual(
      (await listed()).map((event) => event.receiptId),
      [receiptId],
    );
  });

  it("refuses an event of another type, and one whose content has expired", async () => {
    const { database, save, trigger, listed, start } = await world();
    await save({ on: "github.issues" }, trigger.id);
    assert.deepEqual(await listed(), []);
    assert.deepEqual(await start("one"), { status: "refused", reason: "event_type_mismatch" });

    await save({}, trigger.id);
    await testDatabaseRuntime(database).query(
      `update provider_event_receipts
          set payload = '{}', payload_expiry_state = 'expired', payload_expired_at = now()`,
    );
    assert.deepEqual(await listed(), []);
    assert.deepEqual(await start("two"), { status: "refused", reason: "payload_expired" });
  });

  it("hides the trigger from a caller limited to another, and refuses a member", async () => {
    const { testRuns, receiptId } = await world();
    const test = { receiptId, postReplies: false, requestKey: "one" };
    assert.deepEqual(await testRuns.start({ ...admin, canRead: () => false }, "review", test), {
      status: "trigger_not_found",
    });
    assert.deepEqual(await testRuns.start({ ...admin, manager: false }, "review", test), {
      status: "refused",
      reason: "not_allowed",
    });
  });
});

describe("test runs and a trigger's limits", () => {
  it("neither add to the failures in a row nor wait for a paused trigger", async () => {
    const { database, save, trigger, started } = await world();
    await save({ limits: "{ consecutive_failures: 2 }" }, trigger.id);
    for (const key of ["one", "two", "three"]) {
      const run = await started(key);
      assert.equal(run.status, "running");
      await database.failWorkflowRun(run.id, "failed", "boom");
    }
    const [stored] = await database.listOrganizationTriggers(ORG);
    assert.ok(stored);
    const revision = await database.findActiveProjectConfiguration(stored.runtimeProjectId);
    assert.ok(revision);
    const key = { projectId: stored.runtimeProjectId, scope: "review", revisionId: revision.id };
    const request = { ...key, runNames: ["review"], failures: 2 };
    assert.equal(await database.limits.pauseIfFailing(request), false);
  });
});
