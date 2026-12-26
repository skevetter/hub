import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it, vi } from "vitest";
import { compiledConfigurationHash, type CompiledHubConfig } from "../config/compiler.js";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { manualReceipt } from "../db/test-utils/seed-run.js";
import { listRunsPerDay } from "../home/runs-per-day.js";
import type { AcceptedTriggerRunRecord, Database } from "../db/types.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { compileTriggerDocument } from "../triggers/configuration/index.js";
import type { AcceptedTriggerProviderMatch, TriggerProvider } from "../triggers/index.js";
import { parseInvocation } from "../triggers/invocation.js";
import { isQueuedRun, readRunConcurrencyNote } from "../triggers/run-queue.js";
import { createDurableWorkflowHandler } from "./engine.js";
import type { SendRequest } from "./http-request.js";

const ORGANIZATION = "org-1";

function document(concurrency: string, maxRuntime: string): string {
  return `
name: deploy
on:
  manual.run:
    filters:
      from_users: [alice]
inputs:
  name:
    type: string
  branch:
    type: string
    default: main
${concurrency}
max_runtime: ${maxRuntime}
target:
  daemon: devbox
  cwd: /workspace/webapp
steps:
  - id: call
    request:
      method: GET
      url: https://service.example/\${{ paseo.inputs.name }}
    max_runtime: 5m
`;
}

/** A request whose answer the test decides when to give, so a run keeps its slot until then. */
function heldRequests() {
  const held: { url: string; answer: () => void }[] = [];
  const send: SendRequest = (request) =>
    new Promise((resolve, reject) => {
      request.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      held.push({
        url: request.url.pathname.slice(1),
        answer: () =>
          resolve({ status: 200, contentType: "text/plain", body: "", truncated: false }),
      });
    });
  return { held, send, urls: () => held.map((request) => request.url) };
}

async function fixture(concurrency: string, maxRuntime = "24h") {
  const database = await createTestDatabase({ organizationIds: [ORGANIZATION] });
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
  const compiled = compileTriggerDocument(document(concurrency, maxRuntime));
  if (compiled.environment.kind !== "daemon") throw new Error("expected a daemon target");
  const configuration: CompiledHubConfig = {
    environments: [{ ...compiled.environment, daemonId: "daemon-1" }],
    triggers: compiled.events,
  };
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "test" },
    normalizedConfiguration: configuration,
    contentHash: compiledConfigurationHash(configuration),
    createdByUserId: "user-1",
  });
  await database.activateProjectConfigurationRevision(project.id, revision.id, []);
  let next = { prompt: "", branch: "main" };
  const provider = {
    name: "manual",
    eventNames: ["manual.run"] as const,
    async match(): Promise<readonly AcceptedTriggerProviderMatch[]> {
      const [trigger] = configuration.triggers;
      assert.ok(trigger);
      const invocation = parseInvocation(
        `name=${next.prompt} branch=${next.branch} go`,
        trigger.inputs,
      );
      if (invocation.status !== "accepted") throw new Error("invocation rejected");
      return [
        {
          triggerName: trigger.name,
          triggerContext: {
            provider: "manual",
            deliveryId: next.prompt,
            event: { manual: { actor: "alice" } },
          },
          outputContext: { provider: "manual", actor: "alice" },
          configurationRevisionId: revision.id,
          hubConfig: configuration,
          conversation: null,
          invocation,
        },
      ];
    },
  } satisfies TriggerProvider;
  // Ahead of the real clock, so every retry the gate asks for comes due when the test says.
  let clock = Date.now();
  const requests = heldRequests();
  const createEngine = () =>
    createDurableWorkflowHandler({
      database,
      entitlements,
      providers: [provider],
      sendRequest: requests.send,
      now: () => new Date(clock),
    });
  const { handler, engine } = createEngine();
  const receipts = new Map<string, string>();

  const deliver = async (receiptId: string) => {
    clock += 1;
    await handler({
      providerEventReceiptId: receiptId,
      organizationId: ORGANIZATION,
      projectId: project.id,
      configurationRevisionId: revision.id,
      source: "manual.run",
      deliveryId: receiptId,
      payload: {},
      receivedAt: new Date(clock),
      connectionId: null,
      resourceId: null,
    });
  };
  const accept = async (prompt: string, branch = "main") => {
    next = { prompt, branch };
    const receiptId = await manualReceipt(database, ORGANIZATION, project.id);
    receipts.set(prompt, receiptId);
    await deliver(receiptId);
  };
  const redeliver = async (prompt: string) => {
    next = { prompt, branch: "main" };
    await deliver(receipts.get(prompt) ?? "");
  };
  const recorded = async (prompt: string) =>
    database.findTriggerRunsByProviderEventReceiptId(receipts.get(prompt) ?? "");
  const outcomes = async (...prompts: string[]) =>
    (await Promise.all(prompts.map(recorded))).flat().map((found) => found.outcome);
  const skipped = async (prompt: string) => {
    const [found] = await recorded(prompt);
    assert.ok(found?.outcome === "rejected");
    return found;
  };
  const run = async (prompt: string): Promise<AcceptedTriggerRunRecord> => {
    const [found] = await database.findTriggerRunsByProviderEventReceiptId(
      receipts.get(prompt) ?? "",
    );
    assert.ok(found?.outcome === "accepted");
    return found;
  };
  /** Past every retry delay, then one pass of the worker. */
  const tick = async () => {
    clock += 10_000;
    await engine.processAvailable();
  };
  const finish = async (prompt: string) => {
    requests.held.find((request) => request.url === prompt)?.answer();
    await vi.waitFor(async () => {
      await engine.processAvailable();
      assert.equal((await run(prompt)).status, "succeeded");
    });
  };
  const sent = async (...urls: string[]) => {
    await vi.waitFor(() => assert.deepEqual(requests.urls(), urls));
  };
  return {
    database,
    engine,
    project,
    accept,
    redeliver,
    outcomes,
    skipped,
    run,
    tick,
    finish,
    sent,
    requests,
    createEngine,
    advance: (ms: number) => (clock += ms),
    now: () => new Date(clock),
  };
}

async function settled(database: Database, runId: string) {
  const run = await database.findTriggerRunById(runId);
  assert.ok(run?.outcome === "accepted");
  return run;
}

describe("trigger concurrency limit", () => {
  it("runs one at a time, in the order the events arrived", async () => {
    const context = await fixture("concurrency:\n  limit: 1");
    for (const name of ["first", "second", "third"]) await context.accept(name);

    await context.tick();
    await context.sent("first");
    assert.equal((await context.run("second")).status, "running");
    assert.equal((await context.run("second")).concurrencyStartedAt, null);

    await context.finish("first");
    await context.tick();
    await context.sent("first", "second");
    await context.finish("second");
    await context.tick();
    await context.sent("first", "second", "third");
    await context.finish("third");
  });

  it("shows a waiting run as queued, behind the runs ahead of it", async () => {
    const context = await fixture("concurrency:\n  limit: 1");
    for (const name of ["first", "second", "third"]) await context.accept(name);
    await context.tick();
    await context.sent("first");
    const third = await context.run("third");

    assert.deepEqual(await readRunConcurrencyNote(context.database.concurrency, third), {
      state: "waiting",
      ahead: 2,
    });
    assert.equal(isQueuedRun(await context.run("first")), false);
    const listed = await context.database.listOrganizationRunsSince(ORGANIZATION, new Date(0), 10);
    assert.equal(listed.filter((run) => run.queued).length, 2);
  });

  it("looks only now and then at the runs behind the next one", { timeout: 60_000 }, async () => {
    const context = await fixture("concurrency:\n  limit: 1");
    for (let index = 0; index < 20; index += 1) await context.accept(`run${String(index)}`);
    await context.tick();
    await context.sent("run0");
    const admit = vi.spyOn(context.database.concurrency, "admit");

    for (let pass = 0; pass < 3; pass += 1) await context.tick();

    assert.equal(admit.mock.calls.length, 3);
    await context.finish("run0");
    await context.tick();
    await context.sent("run0", "run1");
  });

  it("fills two slots freed together without waiting out the long retry", async () => {
    const context = await fixture("concurrency:\n  limit: 2");
    for (const name of ["first", "second", "third", "fourth"]) await context.accept(name);
    await context.tick();
    await context.sent("first", "second");
    await context.tick();

    for (const request of context.requests.held) request.answer();
    await vi.waitFor(async () => {
      await context.engine.processAvailable();
      assert.deepEqual(context.requests.urls(), ["first", "second", "third", "fourth"]);
    });
  });

  it("runs as many as the limit allows", async () => {
    const context = await fixture("concurrency:\n  limit: 2");
    for (const name of ["first", "second", "third"]) await context.accept(name);

    await context.tick();
    await context.sent("first", "second");
    await context.finish("second");
    await context.tick();
    await context.sent("first", "second", "third");
  });

  it("counts each group on its own", async () => {
    const context = await fixture("concurrency:\n  limit: 1\n  group: ${{ paseo.inputs.branch }}");
    await context.accept("first", "main");
    await context.accept("second", "main");
    await context.accept("third", "next");

    await context.tick();
    await context.sent("first", "third");
    assert.equal((await context.run("third")).concurrencyGroup, "deploy:next");
  });

  it("fails a run whose group renders blank", async () => {
    const context = await fixture('concurrency:\n  limit: 1\n  group: "  "');
    await context.accept("first");
    await context.tick();

    const run = await context.run("first");
    assert.equal(run.status, "failed");
    assert.equal(run.failureReason, "concurrency_group_invalid");
    await context.sent();
  });

  it("cancels the running run for the newest one", async () => {
    const context = await fixture("concurrency:\n  limit: 1\n  when_full: cancel_running");
    await context.accept("first");
    await context.tick();
    await context.sent("first");

    await context.accept("second");
    await context.accept("third");
    await context.tick();

    // Whichever run is looked at first, each replaced run points at a newer one.
    const second = await context.run("second");
    const third = await context.run("third");
    const first = await context.run("first");
    assert.deepEqual([first.status, second.status], ["canceled", "canceled"]);
    assert.ok([second.id, third.id].includes(first.supersededByRunId ?? ""));
    assert.equal(second.supersededByRunId, third.id);
    await context.tick();
    await context.sent("first", "third");
  });

  it("skips, and records, what arrives while a skip trigger is full", async () => {
    const context = await fixture("concurrency:\n  limit: 1\n  when_full: skip");
    await context.accept("first");
    await context.accept("second");
    await context.tick();
    await context.sent("first");

    const first = await context.run("first");
    const second = await context.skipped("second");
    assert.equal(second.status, "rejected");
    assert.deepEqual(second.rejection, {
      code: "already_running",
      trigger: "deploy",
      limit: 1,
      runId: first.id,
    });
    assert.deepEqual(await readRunConcurrencyNote(context.database.concurrency, second), {
      state: "skipped",
      holderRunId: first.id,
    });
    const listed = await context.database.listOrganizationRunsSince(ORGANIZATION, new Date(0), 10);
    assert.deepEqual(
      listed.map((run) => run.skipped === true),
      [true, false],
    );

    // A skip is neither a run nor a failure in the counts.
    const days = await listRunsPerDay(
      testDatabaseRuntime(context.database),
      ORGANIZATION,
      new Date(0),
      new Date(context.now().getTime() + 1),
    );
    assert.deepEqual(
      days.map(({ total, failed }) => [total, failed]),
      [[1, 0]],
    );

    await context.finish("first");
    await context.accept("third");
    await context.tick();
    await context.sent("first", "third");
    await context.finish("third");
  });

  it("lets only one of two events at once take the last slot", async () => {
    const context = await fixture("concurrency:\n  limit: 1\n  when_full: skip");
    await Promise.all([context.accept("first"), context.accept("second")]);

    const outcomes = await context.outcomes("first", "second");
    assert.deepEqual(outcomes.toSorted(), ["accepted", "rejected"]);
  });

  it("keeps a delivery's first answer when it is delivered again", async () => {
    const context = await fixture("concurrency:\n  limit: 1\n  when_full: skip");
    await context.accept("first");
    await context.accept("second");
    await context.tick();
    await context.finish("first");

    await context.redeliver("second");

    assert.deepEqual(await context.outcomes("second"), ["rejected"]);
  });

  it("leaves alone a run that shares its agent session", async () => {
    const context = await fixture("concurrency:\n  limit: 1\n  when_full: cancel_running");
    await context.accept("first");
    await context.tick();
    const cancel = vi.spyOn(context.database, "cancelTriggerRun").mockImplementation(async () => ({
      run: await context.run("first"),
      transitioned: false,
      executionIds: [],
      conflict: 1,
    }));
    await context.accept("second");
    await context.tick();

    assert.deepEqual(cancel.mock.calls[0]?.[0].confirmedPeerCount, 0);
    assert.equal((await context.run("first")).status, "running");
    assert.equal((await context.run("second")).concurrencyStartedAt, null);
    await context.sent("first");
  });

  it("does not hold a started run again after a restart", async () => {
    const context = await fixture("concurrency:\n  limit: 1");
    await context.accept("first");
    await context.tick();
    const admit = vi.spyOn(context.database.concurrency, "admit");
    context.advance(60_000);
    await context.createEngine().engine.processAvailable();

    assert.equal(admit.mock.calls.length, 0);
  });

  it("times a waiting run out when its own deadline passes", async () => {
    const context = await fixture("concurrency:\n  limit: 1", "1h");
    await context.accept("first");
    await context.accept("second");
    await context.tick();

    context.advance(2 * 3_600_000);
    await context.tick();

    const second = await settled(context.database, (await context.run("second")).id);
    assert.equal(second.status, "timed_out");
    assert.equal(second.deadlineKind, "whole_run");
    assert.equal(second.concurrencyStartedAt, null);
  });

  it("never admits more than the limit when many ask at once", async () => {
    const context = await fixture("concurrency:\n  limit: 3");
    const names = Array.from({ length: 50 }, (_, index) => `run-${index}`);
    for (const name of names) await context.accept(name);
    const runs = await Promise.all(names.map((name) => context.run(name)));
    const request = (runId: string) =>
      context.database.concurrency.admit({
        runId,
        projectId: context.project.id,
        group: "deploy:",
        limit: 3,
        whenFull: "queue",
        now: context.now(),
      });

    // Every run has to be known to the group before order can be judged.
    for (const run of runs.slice(0, 3)) await request(run.id);
    await Promise.all(runs.map((run) => request(run.id)));

    const { rows } = await testDatabaseRuntime(context.database).query<{ started: number }>(
      "select count(*)::int as started from trigger_runs where concurrency_started_at is not null",
    );
    assert.equal(rows[0]?.started, 3);
  });

  it("asks nothing of the store when the trigger sets no limit", async () => {
    const context = await fixture("");
    const admit = vi.spyOn(context.database.concurrency, "admit");
    const waiting = vi.spyOn(context.database.concurrency, "oldestWaiting");
    await context.accept("first");
    await context.accept("second");
    await context.tick();
    await context.sent("first", "second");
    await context.finish("first");

    assert.equal(admit.mock.calls.length, 0);
    assert.equal(waiting.mock.calls.length, 0);
  });
});
