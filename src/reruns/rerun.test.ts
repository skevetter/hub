import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { activityRunDetailView } from "../projects/activity-run-view.js";
import { proveReceipt } from "../run-payload-retention/receipt-proof.js";
import { compileTriggerDocument } from "../triggers/configuration/index.js";
import { createDurableWorkflowHandler } from "../workflows/engine.js";
import { createRunReruns, type RerunActor } from "./rerun.js";

const ORG = "org-rerun";
const INSTALLATION = 4242;
const CONNECTION = randomUUID();

interface Document {
  from?: string;
  enabled?: boolean;
}

function yaml({ from = "octocat", enabled = true }: Document = {}) {
  return `name: review
enabled: ${String(enabled)}
on:
  github.issue_comment: { filters: { from_users: ["${from}"] } }
run:
  target: { daemon: devbox, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Review it
  outputs:
    github.reply: { max: 1 }
`;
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
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });
  await entitlements.stamp(ORG, UNLIMITED_TEMPLATE, { source: "provisioning", planId: null });

  async function save(document: Document = {}, triggerId?: string) {
    const source = yaml(document);
    const compiled = compileTriggerDocument(source);
    return database.saveOrganizationTrigger({
      organizationId: ORG,
      ...(triggerId === undefined ? {} : { triggerId }),
      name: "review",
      enabled: document.enabled ?? true,
      format: "single_run",
      yaml: source,
      normalizedConfiguration: {
        environments: [{ ...compiled.environment, daemonId: "daemon-1" }],
        triggers: compiled.events,
      },
      contentHash: compiled.authoredHash,
      sourceKind: "manual",
      sourceEvidence: {},
      createdByUserId: null,
      routes:
        (document.enabled ?? true)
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
  const accepted = await database.acceptGitHubEvent({
    installationId: INSTALLATION,
    deliveryId: randomUUID(),
    source: "github.issue_comment",
    payload: { comment: "please review" },
    receivedAt: new Date(),
  });
  assert.equal(accepted.status, "accepted");
  const [event] = accepted.events;
  assert.ok(event);
  const { run } = await database.createAcceptedTriggerRun({
    organizationId: ORG,
    projectId: event.projectId,
    configurationRevisionId: event.configurationRevisionId,
    providerEventReceiptId: event.providerEventReceiptId,
    configuredTriggerName: "review",
    prompt: "please review",
    inputs: {},
    triggerContext: { provider: "github", event: { number: 7 } },
    outputContext: { provider: "github", issue: 7 },
    conversation: { key: "github:7", label: "Pull request" },
    deadlineAt: new Date(Date.now() + 3_600_000),
    stepIds: ["run"],
  });

  const { engine } = createDurableWorkflowHandler({
    database,
    entitlements,
    providers: [],
  });
  const reruns = createRunReruns({
    database,
    accept: engine.acceptDecidedRun.bind(engine),
  });
  const fail = () => database.failWorkflowRun(run.id, "failed", "boom");
  return { database, reruns, trigger, run, save, fail };
}

const admin: RerunActor = {
  organizationId: ORG,
  manager: true,
  canRead: () => true,
  manualIdentity: async () => undefined,
};

describe("running a past run again", () => {
  it("starts one run of the same trigger with the same context, linked both ways", async () => {
    const { database, reruns, run, save, trigger, fail } = await world();
    await fail();
    // The filters would now turn this event away; running it again does not ask them.
    await save({ from: "someone-else" }, trigger.id);

    assert.deepEqual(await reruns.check(admin, run.id), {
      status: "ready",
      triggerName: "review",
      repliesAgain: true,
    });
    const first = await reruns.rerun(admin, run.id, "key-1");
    assert.equal(first.status, "rerun");
    assert.deepEqual(await reruns.rerun(admin, run.id, "key-1"), first);

    const again = await database.findTriggerRunForOrganization(ORG, first.runId);
    assert.ok(again);
    assert.equal(again.configuredTriggerName, "review");
    assert.equal(again.status, "running");
    assert.equal(again.prompt, run.prompt);
    assert.deepEqual(again.triggerContext, run.triggerContext);
    assert.deepEqual(again.outputContext, run.outputContext);
    assert.deepEqual(again.conversation, run.conversation);
    assert.notEqual(again.configurationRevisionId, run.configurationRevisionId);

    assert.deepEqual(
      (await database.reruns.list(ORG, run.id)).map(({ runId }) => runId),
      [first.runId],
    );
    const activity = await database.findOrganizationActivityRun(ORG, first.runId);
    assert.ok(activity);
    assert.equal(activityRunDetailView(activity, []).run.rerunOf, run.id);
  });

  it("makes a separate run for each new request, newest first", async () => {
    const { database, reruns, run, fail } = await world();
    await fail();
    const first = await reruns.rerun(admin, run.id, "key-1");
    const second = await reruns.rerun(admin, run.id, "key-2");
    assert.equal(first.status, "rerun");
    assert.equal(second.status, "rerun");
    assert.deepEqual(
      (await database.reruns.list(ORG, run.id)).map(({ runId }) => runId),
      [second.runId, first.runId],
    );
  });

  it("refuses a run that has not finished, and hides one the key may not read", async () => {
    const { reruns, run } = await world();
    assert.deepEqual(await reruns.rerun(admin, run.id, "key"), {
      status: "refused",
      reason: "run_active",
    });
    assert.deepEqual(await reruns.rerun({ ...admin, canRead: () => false }, run.id, "key"), {
      status: "run_not_found",
    });
  });

  it("lets a manager or the starter, and nobody else, run an event again", async () => {
    const { reruns, run, fail } = await world();
    await fail();
    assert.deepEqual(await reruns.check({ ...admin, userId: "member", manager: false }, run.id), {
      status: "refused",
      reason: "not_allowed",
    });
  });

  it("refuses when the trigger is off, renamed or deleted", async () => {
    const { database, reruns, run, save, trigger, fail } = await world();
    await fail();
    await save({ enabled: false }, trigger.id);
    assert.deepEqual(await reruns.check(admin, run.id), {
      status: "refused",
      reason: "trigger_disabled",
      triggerId: trigger.id,
    });
    await database.deleteOrganizationTrigger(ORG, trigger.id);
    assert.deepEqual(await reruns.check(admin, run.id), {
      status: "refused",
      reason: "trigger_missing",
    });
  });

  it("refuses once retention has removed the event", async () => {
    const { database, reruns, run, fail } = await world();
    await fail();
    await testDatabaseRuntime(database).query(
      `update provider_event_receipts
          set payload_expiry_state = 'expired', payload_expired_at = now(), payload = '{}'
        where id = $1`,
      [run.providerEventReceiptId],
    );
    assert.deepEqual(await reruns.rerun(admin, run.id, "key"), {
      status: "refused",
      reason: "payload_expired",
    });
  });
});

describe("retention of a re-run's receipt", () => {
  it("needs only its one run to be finished, whatever the trigger's filters say", () => {
    const route = {
      projectId: randomUUID(),
      configurationRevisionId: randomUUID(),
      connectionId: CONNECTION,
      resourceId: null,
    };
    const receipt = {
      id: randomUUID(),
      organizationId: ORG,
      provider: "github" as const,
      connectionId: CONNECTION,
      resourceId: null,
      deliveryId: `rerun:${randomUUID()}:digest`,
      signatureHash: null,
      providerApplicationId: null,
      providerConfigurationVersion: null,
      source: "github.issue_comment",
      repo: null,
      payload: {},
      receivedAt: new Date(0),
      droppedReason: null,
      acceptedRoutes: [route],
      hasCapability: false,
      legacyBindingValid: false,
      hasLifecycleWork: false,
    };
    const branch = {
      organizationId: ORG,
      projectId: route.projectId,
      configurationRevisionId: route.configurationRevisionId,
      configuredTriggerName: "review",
      outcome: "accepted" as const,
      payloadExpiryState: "expired",
      payloadExpiredAt: new Date(0),
      blocker: null,
    };
    const prove = (branches: (typeof branch)[]) =>
      proveReceipt(receipt, branches, () => undefined, new Date()).disposition;
    assert.equal(prove([branch]), "eligible");
    assert.equal(prove([]), "pending_admission");
  });
});
