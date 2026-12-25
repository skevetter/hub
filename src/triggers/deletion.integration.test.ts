import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { AuthServer } from "../auth/server.js";
import { OrganizationTriggerNotFoundError } from "../db/errors.js";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { ProjectCommandError } from "../projects/command-error.js";
import { acceptingAgentValidator } from "../test-utils/agent-validator.js";
import { enrollTestDaemon, TEST_DAEMON_SLUG } from "../test-utils/project-configuration.js";
import { TriggerDashboard } from "./dashboard.js";
import { OrganizationTriggerStore } from "./store.js";

const ORGANIZATION = "org-1";
const validator = acceptingAgentValidator();
const request = new Request("https://hub.test/o/acme/triggers");

const YAML = `name: nightly
enabled: true
on:
  manual.run: {}
  schedule.tick:
    recurrence: { start: "2099-01-01T00:00:00", rule: FREQ=DAILY, timezone: UTC }
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Run it
`;

async function setup() {
  const database = await createTestDatabase({
    memberships: [
      membership(ORGANIZATION, "acme", "owner-1", "owner"),
      membership(ORGANIZATION, "acme", "member-1", "member"),
      membership("org-2", "other", "owner-2", "owner"),
    ],
  });
  await enrollTestDaemon(database, ORGANIZATION);
  const store = new OrganizationTriggerStore(database, ORGANIZATION, validator);
  const trigger = await store.save({ yaml: YAML, userId: "owner-1" });
  return { database, store, trigger };
}

function membership(
  organizationId: string,
  slug: string,
  userId: string,
  role: "owner" | "member",
) {
  return {
    userId,
    organizationId,
    organizationSlug: slug,
    organizationName: slug,
    membershipId: `${userId}-membership`,
    role,
  };
}

function dashboardFor(database: Awaited<ReturnType<typeof createTestDatabase>>, userId: string) {
  const auth: AuthServer = {
    handle: () => Promise.resolve(new Response()),
    resources: () => Promise.reject(new Error("unused")),
    resolveOrganizationAccess: () => Promise.reject(new Error("unused")),
    resolveAccount: () =>
      Promise.resolve({
        session: { id: "session-1", activeOrganizationId: ORGANIZATION },
        account: { id: userId, name: "User", email: `${userId}@example.test` },
        isInstanceOperator: false,
      }),
    rejectCookieMutation: () => undefined,
    close: () => Promise.resolve(),
  };
  return new TriggerDashboard(database, auth, validator);
}

async function acceptRun(
  database: Awaited<ReturnType<typeof createTestDatabase>>,
  projectId: string,
  deliveryId = "delivery-1",
) {
  const revision = await database.findActiveProjectConfiguration(projectId);
  assert.ok(revision);
  const receivedAt = new Date();
  const receipt = await database.persistManualEvent({
    organizationId: ORGANIZATION,
    projectId,
    deliveryId,
    source: "manual.run",
    payload: {},
    receivedAt,
  });
  assert.equal(receipt.status, "accepted");
  if (receipt.status !== "accepted") throw new Error("receipt was not accepted");
  await database.createAcceptedTriggerRun({
    organizationId: ORGANIZATION,
    projectId,
    configurationRevisionId: revision.id,
    providerEventReceiptId: receipt.event.providerEventReceiptId,
    configuredTriggerName: "nightly",
    prompt: "run it",
    inputs: {},
    triggerContext: {},
    outputContext: {},
    deadlineAt: new Date(Date.now() + 3_600_000),
    createdAt: receivedAt,
    stepIds: ["run"],
  });
}

async function runsOf(database: Awaited<ReturnType<typeof createTestDatabase>>) {
  const runs = await database.listOrganizationRunsSince(ORGANIZATION, new Date(0), 10);
  return Promise.all(runs.map(({ id }) => database.findTriggerRunById(id)));
}

describe("runs which have not started when their trigger goes away", () => {
  const off = YAML.replace("enabled: true", "enabled: false");

  async function waitingRuns() {
    const context = await setup();
    const { database, trigger } = context;
    for (const delivery of ["first", "second", "third"]) {
      await acceptRun(database, trigger.runtimeProjectId, delivery);
    }
    const [started] = (await runsOf(database)).toReversed();
    assert.ok(started?.outcome === "accepted");
    const [step] = await database.listWorkflowStepRunsForTriggerRun(started.id);
    assert.ok(step);
    await testDatabaseRuntime(database).query(
      "update workflow_step_runs set status = 'running' where id = $1",
      [step.id],
    );
    return { ...context, startedId: started.id };
  }

  async function outcomes(database: Awaited<ReturnType<typeof createTestDatabase>>, id: string) {
    return (await runsOf(database)).map((run) => {
      assert.ok(run?.outcome === "accepted");
      return [run.id === id, run.status, run.failureReason];
    });
  }

  it.each([
    ["deleting", "trigger_deleted"],
    ["turning off", "trigger_turned_off"],
  ])("are canceled by %s it, and say why", async (action, reason) => {
    const { database, store, trigger, startedId } = await waitingRuns();
    assert.equal(await database.concurrency.countUnstarted(ORGANIZATION, trigger.id), 2);

    if (action === "deleting") await store.delete(trigger.id);
    else await store.save({ triggerId: trigger.id, yaml: off, userId: "owner-1" });

    assert.deepEqual(await outcomes(database, startedId), [
      [false, "canceled", reason],
      [false, "canceled", reason],
      [true, "running", null],
    ]);
  });

  it("are left alone by a save which keeps the trigger on", async () => {
    const { database, store, trigger } = await waitingRuns();

    await store.save({
      triggerId: trigger.id,
      yaml: YAML.replace("Run it", "Run it again"),
      userId: "owner-1",
    });

    assert.equal(await database.concurrency.countUnstarted(ORGANIZATION, trigger.id), 2);
  });

  it("are not counted for another organization", async () => {
    const { database, trigger } = await waitingRuns();

    assert.equal(await database.concurrency.countUnstarted("org-2", trigger.id), 0);
  });
});

describe("deleting a trigger", () => {
  it("removes it and frees its name", async () => {
    const { database, store, trigger } = await setup();

    await dashboardFor(database, "owner-1").delete(request, "acme", trigger.id);

    assert.deepEqual(await store.list(), []);
    assert.equal(await store.find(trigger.id), undefined);
    const replacement = await store.save({ yaml: YAML, userId: "owner-1" });
    assert.notEqual(replacement.id, trigger.id);
    assert.equal(replacement.name, "nightly");
  });

  it("keeps its past runs in Activity under its name", async () => {
    const { database, trigger } = await setup();
    await acceptRun(database, trigger.runtimeProjectId);
    const dashboard = dashboardFor(database, "owner-1");

    await dashboard.delete(request, "acme", trigger.id);

    const page = await dashboard.activityPage(request, "acme", {});
    assert.deepEqual(
      page.activity.map(({ triggerId, triggerName }) => ({ triggerId, triggerName })),
      [{ triggerId: trigger.id, triggerName: "nightly" }],
    );
    assert.deepEqual(page.triggers, [{ id: trigger.id, name: "nightly (deleted)" }]);
    const recent = await database.listOrganizationRunsSince(ORGANIZATION, new Date(0), 10);
    assert.deepEqual(
      recent.map(({ triggerName }) => triggerName),
      ["nightly"],
    );
  });

  it("cannot be brought back by a save from an editor left open", async () => {
    const { store, trigger } = await setup();
    await store.delete(trigger.id);

    await assert.rejects(
      store.save({ triggerId: trigger.id, yaml: YAML, userId: "owner-1" }),
      OrganizationTriggerNotFoundError,
    );
    await assert.rejects(store.delete(trigger.id), OrganizationTriggerNotFoundError);
    assert.deepEqual(await store.list(), []);
  });

  it("is refused to a member and to another organization", async () => {
    const { database, store, trigger } = await setup();

    await assert.rejects(
      dashboardFor(database, "member-1").delete(request, "acme", trigger.id),
      ProjectCommandError,
    );
    await assert.rejects(
      new OrganizationTriggerStore(database, "org-2", validator).delete(trigger.id),
      OrganizationTriggerNotFoundError,
    );
    assert.equal((await store.list()).length, 1);
  });
});
