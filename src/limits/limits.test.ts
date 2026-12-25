import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it, vi } from "vitest";
import { AlertNotifier } from "../alerts/notifier.js";
import { compiledConfigurationHash, type CompiledHubConfig } from "../config/compiler.js";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { manualReceipt } from "../db/test-utils/seed-run.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { compileTriggerDocument } from "../triggers/configuration/index.js";
import type { AcceptedTriggerProviderMatch, TriggerProvider } from "../triggers/index.js";
import { formatInvocationRejection, parseInvocation } from "../triggers/invocation.js";
import { createDurableWorkflowHandler } from "../workflows/engine.js";
import type { SendRequest } from "../workflows/http-request.js";
import { LimitsGate } from "./gate.js";

const ORGANIZATION = "org-1";
const HOUR = 60 * 60_000;

function document(limits: string): string {
  return `
name: deploy
on:
  manual.run:
    filters:
      from_users: [alice]
inputs:
  name:
    type: string
${limits}
max_runtime: 24h
target:
  daemon: devbox
  cwd: /workspace/webapp
steps:
  - id: first
    request:
      method: GET
      url: https://service.example/\${{ paseo.inputs.name }}
    max_runtime: 5m
  - id: second
    request:
      method: GET
      url: https://service.example/\${{ paseo.inputs.name }}-again
    max_runtime: 5m
`;
}

/** Requests the test answers when it decides to. */
function heldRequests() {
  const held = new Map<string, (status: number) => void>();
  const send: SendRequest = (request) =>
    new Promise((resolve, reject) => {
      request.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      held.set(request.url.pathname.slice(1), (status) =>
        resolve({ status, contentType: "text/plain", body: "", truncated: false }),
      );
    });
  return { held, send };
}

const turnOfTheLoop = () => new Promise((resolve) => setImmediate(resolve));

async function fixture(limits: string) {
  const database = await createTestDatabase({ organizationIds: [ORGANIZATION] });
  const sql = testDatabaseRuntime(database);
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });
  await entitlements.stamp(ORGANIZATION, UNLIMITED_TEMPLATE, {
    source: "provisioning",
    planId: null,
  });
  const project = await database.createProject({
    organizationId: ORGANIZATION,
    name: "Limited",
    slug: randomUUID(),
    createdByUserId: "user-1",
  });
  const compiled = compileTriggerDocument(document(limits));
  if (compiled.environment.kind !== "daemon") throw new Error("expected a daemon target");
  const configuration: CompiledHubConfig = {
    environments: [{ ...compiled.environment, daemonId: "daemon-1" }],
    triggers: compiled.events,
  };
  const save = async () => {
    const revision = await database.insertProjectConfigurationRevision({
      projectId: project.id,
      sourceKind: "manual",
      sourceEvidence: { kind: "test" },
      normalizedConfiguration: configuration,
      contentHash: compiledConfigurationHash(configuration),
      createdByUserId: "user-1",
    });
    await database.activateProjectConfigurationRevision(project.id, revision.id, []);
    return revision.id;
  };
  let revisionId = await save();
  let prompt = "";
  const provider = {
    name: "manual",
    eventNames: ["manual.run"] as const,
    async match(): Promise<readonly AcceptedTriggerProviderMatch[]> {
      const [trigger] = configuration.triggers;
      assert.ok(trigger);
      const invocation = parseInvocation(`name=${prompt} go`, trigger.inputs);
      if (invocation.status !== "accepted") throw new Error("invocation rejected");
      return [
        {
          triggerName: trigger.name,
          triggerContext: {
            provider: "manual",
            deliveryId: prompt,
            event: { manual: { actor: "alice" } },
          },
          outputContext: { provider: "manual", actor: "alice" },
          configurationRevisionId: revisionId,
          hubConfig: configuration,
          conversation: null,
          invocation,
        },
      ];
    },
  } satisfies TriggerProvider;
  // Ahead of the real clock, so what a test schedules comes due when it says.
  let clock = Date.now();
  const requests = heldRequests();
  const { handler, engine } = createDurableWorkflowHandler({
    database,
    entitlements,
    providers: [provider],
    sendRequest: requests.send,
    now: () => new Date(clock),
  });
  const receipts = new Map<string, string>();

  const deliver = async (name: string) => {
    prompt = name;
    const receiptId =
      receipts.get(name) ?? (await manualReceipt(database, ORGANIZATION, project.id));
    receipts.set(name, receiptId);
    await handler({
      providerEventReceiptId: receiptId,
      organizationId: ORGANIZATION,
      projectId: project.id,
      configurationRevisionId: revisionId,
      source: "manual.run",
      deliveryId: receiptId,
      payload: {},
      receivedAt: new Date(clock),
      connectionId: null,
      resourceId: null,
    });
  };
  const run = async (name: string) => {
    const [found, ...more] = await database.findTriggerRunsByProviderEventReceiptId(
      receipts.get(name) ?? "",
    );
    assert.ok(found);
    assert.equal(more.length, 0);
    return found;
  };
  const refusal = async (name: string) => {
    const found = await run(name);
    return found.outcome === "rejected" ? formatInvocationRejection(found.rejection) : undefined;
  };
  const tick = async () => {
    clock += 10_000;
    await engine.processAvailable();
  };
  const answer = async (path: string, status = 200) => {
    await vi.waitFor(async () => {
      await tick();
      assert.ok(requests.held.has(path));
    });
    requests.held.get(path)?.(status);
  };
  const ends = async (name: string, status: string) => {
    await vi.waitFor(async () => {
      await tick();
      assert.equal((await run(name)).status, status);
    });
  };
  const succeed = async (name: string) => {
    await deliver(name);
    await answer(name);
    await answer(`${name}-again`);
    await ends(name, "succeeded");
  };
  const fail = async (name: string) => {
    await deliver(name);
    await answer(name, 500);
    await ends(name, "failed");
  };
  /** As if an agent of the run had reported this cost; null when it reported none. */
  const spend = async (name: string, costUsd: number | null) => {
    const found = await run(name);
    const [step] = await database.listWorkflowStepRunsForTriggerRun(found.id);
    assert.ok(step);
    const executionId = randomUUID();
    await sql.query(
      `insert into agent_executions
         (id, organization_id, project_id, configuration_revision_id, status, started_at, usage)
       values ($1, $2, $3, $4, 'succeeded', now(), $5::jsonb)`,
      [
        executionId,
        ORGANIZATION,
        project.id,
        found.configurationRevisionId,
        JSON.stringify(costUsd === null ? {} : { costUsd }),
      ],
    );
    await sql.query("update workflow_step_runs set agent_execution_id = $2 where id = $1", [
      step.id,
      executionId,
    ]);
  };
  const pause = () =>
    database.limits.openPause({ projectId: project.id, scope: "deploy", revisionId });
  return {
    database,
    project,
    deliver,
    run,
    refusal,
    tick,
    answer,
    ends,
    succeed,
    fail,
    spend,
    pause,
    requests,
    revisionId: () => revisionId,
    save: async () => (revisionId = await save()),
    advance: (ms: number) => (clock += ms),
    now: () => new Date(clock),
  };
}

describe("daily limits", () => {
  it("rejects the run past daily_runs, until the window has moved on", async () => {
    const context = await fixture("limits:\n  daily_runs: 2");
    await context.deliver("one");
    await context.deliver("two");
    await context.deliver("three");

    assert.equal((await context.run("two")).outcome, "accepted");
    assert.equal(
      await context.refusal("three"),
      "Not started: deploy reached its limit of 2 runs in 24 hours",
    );

    context.advance(25 * HOUR);
    await context.deliver("four");
    assert.equal((await context.run("four")).outcome, "accepted");
  });

  it("answers a delivery seen again as it did the first time", async () => {
    const context = await fixture("limits:\n  daily_runs: 1");
    await context.deliver("one");
    await context.deliver("two");
    await context.deliver("one");
    await context.deliver("two");

    assert.equal((await context.run("one")).outcome, "accepted");
    assert.equal((await context.run("two")).outcome, "rejected");
  });

  it("admits events which arrive together one at a time", async () => {
    const context = await fixture("limits:\n  daily_runs: 1");
    const { projectId, scope } = { projectId: context.project.id, scope: "deploy" };
    const order: number[] = [];
    const takeTurn = (turn: number) => async () => {
      order.push(turn);
      await turnOfTheLoop();
      order.push(turn);
    };
    const gate = new LimitsGate(context.database.limits, context.now);
    const limits = { scope, runNames: ["deploy"], dailyRuns: 1 };
    const admission = { projectId, revisionId: context.revisionId(), limits };
    await Promise.all([1, 2].map((turn) => gate.admit(admission, takeTurn(turn))));
    assert.deepEqual(order, [1, 1, 2, 2]);
  });

  it("stops at the day's spend, counting an unreported cost as nothing", async () => {
    const context = await fixture("limits:\n  daily_cost_usd: 1");
    await context.succeed("one");
    await context.spend("one", 0.6);
    await context.succeed("two");
    await context.spend("two", null);
    await context.succeed("three");
    await context.spend("three", 0.4);
    await context.deliver("four");

    assert.equal(
      await context.refusal("four"),
      "Not started: deploy reached its limit of $1 in 24 hours",
    );
    assert.deepEqual(
      await context.database.limits.usage(
        { projectId: context.project.id, runNames: ["deploy"] },
        new Date(context.now().getTime() - 24 * HOUR),
      ),
      { runs: 3, runsWithoutCost: 1, costUsd: 1, estimatedUsd: 0, estimatedRuns: 0 },
    );
  });
});

describe("run cost limit", () => {
  it("lets the step in progress finish and starts no further one", async () => {
    const context = await fixture("limits:\n  run_cost_usd: 0.5");
    await context.deliver("one");
    await context.answer("one");
    await vi.waitFor(async () => {
      const [first] = await context.database.listWorkflowStepRunsForTriggerRun(
        (await context.run("one")).id,
      );
      assert.equal(first?.status, "succeeded");
    });
    await context.spend("one", 0.5);
    await context.ends("one", "failed");

    const run = await context.run("one");
    assert.ok(run.outcome === "accepted");
    assert.equal(run.failureReason, "run_cost_limit");
    assert.equal(context.requests.held.has("one-again"), false);
  });

  it("leaves a run under its limit alone", async () => {
    const context = await fixture("limits:\n  run_cost_usd: 0.5");
    await context.succeed("one");
  });
});

describe("consecutive failures", () => {
  it("pauses the trigger when the streak completes, and rejects what arrives", async () => {
    const context = await fixture("limits:\n  consecutive_failures: 2");
    await context.fail("one");
    assert.equal(await context.pause(), undefined);
    await context.fail("two");
    await vi.waitFor(async () => assert.equal((await context.pause())?.failures, 2));

    await context.deliver("three");
    assert.equal(
      await context.refusal("three"),
      "Not started: deploy is paused after 2 runs in a row did not finish",
    );
  });

  it("starts counting again after a success", async () => {
    const context = await fixture("limits:\n  consecutive_failures: 2");
    await context.fail("one");
    await context.succeed("two");
    await context.fail("three");
    await context.deliver("four");

    assert.equal((await context.run("four")).outcome, "accepted");
  });

  it("is not reset by a canceled run", async () => {
    const context = await fixture("limits:\n  consecutive_failures: 2");
    await context.fail("one");
    await context.deliver("two");
    await context.database.cancelTriggerRun({
      organizationId: ORGANIZATION,
      triggerRunId: (await context.run("two")).id,
      confirmedPeerCount: 0,
    });
    await context.fail("three");
    await context.deliver("four");

    assert.equal((await context.run("four")).outcome, "rejected");
  });

  it("starts again after a resume, and after the trigger is saved", async () => {
    const context = await fixture("limits:\n  consecutive_failures: 2");
    await context.fail("one");
    await context.fail("two");
    await context.deliver("three");
    const key = { projectId: context.project.id, scope: "deploy" };
    assert.equal(
      await context.database.limits.resume({
        ...key,
        revisionId: context.revisionId(),
        resumedBy: "user-1",
      }),
      true,
    );
    await context.fail("four");
    await context.fail("five");
    await context.deliver("six");
    assert.equal((await context.run("six")).outcome, "rejected");

    await context.save();
    await context.deliver("seven");
    assert.equal((await context.run("seven")).outcome, "accepted");
  });

  it("is paused once however many look at it", async () => {
    const context = await fixture("limits:\n  consecutive_failures: 2");
    await context.fail("one");
    await context.fail("two");
    await context.deliver("three");
    const request = {
      projectId: context.project.id,
      scope: "deploy",
      revisionId: context.revisionId(),
      runNames: ["deploy"],
      failures: 2,
    };

    const paused = await Promise.all([
      context.database.limits.pauseIfFailing(request),
      context.database.limits.pauseIfFailing(request),
    ]);
    assert.deepEqual(paused, [false, false]);
  });
});

describe("limit alerts", () => {
  it("sends one for a pause and one a day for a daily limit", async () => {
    const context = await fixture("limits:\n  daily_runs: 2\n  consecutive_failures: 2");
    const triggerId = randomUUID();
    await testDatabaseRuntime(context.database).query(
      `insert into organization_triggers (id, organization_id, name, format, runtime_project_id)
       values ($1, $2, 'deploy', 'single_run', $3)`,
      [triggerId, ORGANIZATION, context.project.id],
    );
    await context.database.alerts.saveDestination(
      ORGANIZATION,
      { type: "webhook", url: "https://hooks.example.com/T0/secret" },
      new Date(Date.now() - HOUR),
    );
    const sent: string[] = [];
    const notifier = new AlertNotifier({
      store: context.database.alerts,
      baseUrl: "https://hub.example.com",
      send: async (alert) => {
        if (alert.subject.kind.startsWith("trigger_")) sent.push(alert.message.url ?? "");
      },
    });

    await context.succeed("one");
    await context.succeed("two");
    await context.deliver("three");
    await notifier.runOnce();
    await context.deliver("four");
    await notifier.runOnce();

    const url = `https://hub.example.com/o/${ORGANIZATION}/triggers/${triggerId}`;
    assert.deepEqual(sent, [url]);

    await context.save();
    context.advance(25 * HOUR);
    await context.fail("five");
    await context.fail("six");
    await notifier.runOnce();
    await notifier.runOnce();

    assert.deepEqual(sent, [url, url]);
  });
});
