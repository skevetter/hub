import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import type { OperationAuthenticator } from "../auth/operation-auth.js";
import { compiledConfigurationHash, type CompiledHubConfig } from "../config/compiler.js";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import type { Database, DurableProviderEvent, TriggerRunRecord } from "../db/types.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { createPublicApi } from "../public-api/index.js";
import { createDatabasePublicOperationRepository } from "../public-operations/database-adapter.js";
import { createPublicOperations } from "../public-operations/index.js";
import { compileTriggerDocument } from "../triggers/configuration/index.js";
import type { AcceptedTriggerProviderMatch, TriggerProvider } from "../triggers/index.js";
import { parseInvocation } from "../triggers/invocation.js";
import { memberStepOutput } from "../run-timeline/member-redaction.js";
import { readScriptStepHandle, readScriptStepResult } from "./script-output.js";
import { createDurableWorkflowHandler, type DurableWorkflowEngine } from "./engine.js";
import type { OutboundRequest, SendRequest } from "./http-request.js";
import { listRunsAwaitingApproval } from "./wait-queries.js";
import type { ApprovalDecision } from "./wait-output.js";

const MANUAL_EVENT = {
  manual: { actor: "alice", input: "ship it", trigger: "notify", delivery_id: "d-1" },
};

function stepsDocument(steps: string): string {
  return `
name: notify
on:
  manual.run:
    filters:
      from_users: [alice]
target:
  daemon: devbox
  cwd: /workspace/webapp
steps:
${steps}`;
}

interface Fixture {
  database: Database;
  entitlements: EntitlementsService;
  configuration: CompiledHubConfig;
  provider: TriggerProvider;
  trigger: DurableProviderEvent;
  receiptId: string;
}

async function fixture(
  document: string,
  startedByUserId?: string,
  daemonId = "daemon-1",
): Promise<Fixture> {
  const database = await createTestDatabase({ organizationIds: ["org-1"] });
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });
  await entitlements.stamp("org-1", UNLIMITED_TEMPLATE, { source: "provisioning", planId: null });
  const project = await database.createProject({
    organizationId: "org-1",
    name: "Scripts",
    slug: randomUUID(),
    createdByUserId: "user-1",
  });
  const compiled = compileTriggerDocument(document);
  if (compiled.environment.kind !== "daemon") throw new Error("expected a daemon target");
  const configuration: CompiledHubConfig = {
    environments: [{ ...compiled.environment, daemonId }],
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
  const receipt = await database.persistManualEvent({
    organizationId: "org-1",
    projectId: project.id,
    deliveryId: randomUUID(),
    source: "manual.run",
    ...(startedByUserId === undefined ? {} : { startedByUserId }),
    payload: {},
    receivedAt: new Date(),
  });
  if (receipt.status !== "accepted") throw new Error("receipt was not accepted");
  const provider = {
    name: "manual",
    eventNames: ["manual.run"] as const,
    async match(): Promise<readonly AcceptedTriggerProviderMatch[]> {
      const [trigger] = configuration.triggers;
      assert.ok(trigger);
      const invocation = parseInvocation("ship it", trigger.inputs);
      if (invocation.status !== "accepted") throw new Error("invocation rejected");
      return [
        {
          triggerName: trigger.name,
          triggerContext: { provider: "manual", deliveryId: "d-1", event: MANUAL_EVENT },
          outputContext: { provider: "manual", actor: "alice" },
          configurationRevisionId: revision.id,
          hubConfig: configuration,
          conversation: null,
          invocation,
        },
      ];
    },
  } satisfies TriggerProvider;
  return {
    database,
    entitlements,
    configuration,
    provider,
    receiptId: receipt.event.providerEventReceiptId,
    trigger: {
      providerEventReceiptId: receipt.event.providerEventReceiptId,
      organizationId: "org-1",
      projectId: project.id,
      configurationRevisionId: revision.id,
      source: "manual.run",
      deliveryId: receipt.event.deliveryId,
      payload: {},
      receivedAt: new Date(),
      connectionId: null,
      resourceId: null,
    },
  };
}

async function run(context: Fixture): Promise<TriggerRunRecord> {
  const [found] = await context.database.findTriggerRunsByProviderEventReceiptId(context.receiptId);
  assert.ok(found);
  return found;
}

async function stepsOf(context: Fixture) {
  return context.database.listWorkflowStepRunsForTriggerRun((await run(context)).id);
}

const SECOND = 1_000;
const HOUR = 3_600 * SECOND;

/** Sends one request, so a test can see whether the step after a wait ran and what it read. */
const AFTER_APPROVAL = `  - id: apply
    request:
      method: POST
      url: https://service.example/apply
      body:
        decision: \${{ steps.approve.outputs.decision }}
        by: \${{ steps.approve.outputs.decided_by }}
`;

const APPROVAL = stepsDocument(`  - id: approve
    wait:
      approval:
        message: "Ship \${{ paseo.prompt }}?"
${AFTER_APPROVAL}`);

const DELAY = stepsDocument(`  - id: pause
    wait:
      delay: 10m
  - id: apply
    request:
      method: POST
      url: https://service.example/apply
`);

async function harness(document: string) {
  const context = await fixture(document);
  const clock = { at: Date.now() };
  const sent: OutboundRequest[] = [];
  const send: SendRequest = async (request) => {
    sent.push(request);
    return { status: 200, contentType: "application/json", body: "{}", truncated: false };
  };
  const start = () =>
    createDurableWorkflowHandler({
      retry: { sleep: async () => undefined, random: () => 0 },
      database: context.database,
      entitlements: context.entitlements,
      providers: [context.provider],
      sendRequest: send,
      now: () => new Date(clock.at),
    });
  const first = start();
  await first.handler(context.trigger);
  await drain(first.engine);
  return { context, clock, sent, start, engine: first.engine };
}

type Harness = Awaited<ReturnType<typeof harness>>;

/** Enough worker cycles for a run to reach its next wait or its end. */
async function drain(engine: DurableWorkflowEngine) {
  for (let cycle = 0; cycle < 8; cycle += 1) await engine.processAvailable();
}

async function later(held: Harness, milliseconds: number, engine = held.engine) {
  held.clock.at += milliseconds;
  await drain(engine);
}

async function answer(
  held: Harness,
  decision: ApprovalDecision,
  decidedBy = "alice",
  engine = held.engine,
) {
  return engine.decideWaitStep({
    organizationId: "org-1",
    runId: (await run(held.context)).id,
    stepId: "approve",
    decision,
    decidedBy,
    mayDecide: () => true,
  });
}

async function outcome(held: Harness) {
  const current = await run(held.context);
  return {
    status: current.status,
    failureReason: current.outcome === "accepted" ? current.failureReason : undefined,
  };
}

async function statuses(held: Harness) {
  const steps = await stepsOf(held.context);
  return steps.map((step) => step.status);
}

describe("approval steps in the durable workflow engine", () => {
  it("holds the run and lists it as waiting", async () => {
    const held = await harness(APPROVAL);
    await later(held, HOUR);

    assert.equal((await run(held.context)).status, "running");
    assert.deepEqual(await statuses(held), ["running", "pending"]);
    assert.equal(held.sent.length, 0);
    const [waiting] = await stepsOf(held.context);
    assert.deepEqual(waiting?.output, { wait: "approval", message: "Ship ship it?" });
    assert.deepEqual(
      await listRunsAwaitingApproval(testDatabaseRuntime(held.context.database), "org-1"),
      [{ runId: (await run(held.context)).id, triggerName: "notify" }],
    );
  });

  it("continues after an approval and gives later steps the decision", async () => {
    const held = await harness(APPROVAL);

    assert.deepEqual(await answer(held, "approved"), { status: "succeeded" });
    await drain(held.engine);

    assert.equal((await run(held.context)).status, "succeeded");
    assert.deepEqual(JSON.parse(held.sent[0]?.body ?? ""), { decision: "approved", by: "alice" });
    assert.deepEqual(
      await listRunsAwaitingApproval(testDatabaseRuntime(held.context.database), "org-1"),
      [],
    );
  });

  it("fails the run after a rejection and never starts the next step", async () => {
    const held = await harness(APPROVAL);

    assert.deepEqual(await answer(held, "rejected"), { status: "failed" });
    await drain(held.engine);

    assert.deepEqual(await outcome(held), {
      status: "failed",
      failureReason: "approval_rejected",
    });
    assert.equal(held.sent.length, 0);
  });

  it("times out when nobody answers, and then refuses an answer", async () => {
    const held = await harness(
      stepsDocument(`  - id: approve
    max_runtime: 1h
    wait:
      approval: {}
${AFTER_APPROVAL}`),
    );
    await later(held, HOUR + 5 * SECOND);

    const [waiting] = await stepsOf(held.context);
    assert.equal(waiting?.failureReason, "step_hard_timeout");
    assert.notEqual((await run(held.context)).status, "running");
    assert.deepEqual(await answer(held, "approved"), { status: "step_not_waiting" });
    assert.equal(held.sent.length, 0);
  });

  it("is canceled by stopping the run", async () => {
    const held = await harness(APPROVAL);

    const stopped = await held.engine.stopRun(
      { organizationId: "org-1", userId: "user-1", role: "owner" },
      (await run(held.context)).id,
    );
    await drain(held.engine);

    assert.equal(stopped.status, "stopped");
    assert.equal((await run(held.context)).status, "canceled");
    assert.deepEqual(await answer(held, "approved"), { status: "step_not_waiting" });
    assert.equal(held.sent.length, 0);
  });

  it("takes only the first of two answers given at once", async () => {
    const held = await harness(APPROVAL);

    const results = await Promise.all([
      answer(held, "approved", "alice"),
      answer(held, "rejected", "bob"),
    ]);

    const refused = results.filter(({ status }) => status === "step_not_waiting");
    assert.equal(refused.length, 1);
  });

  it("answers only for the organization that owns the run", async () => {
    const held = await harness(APPROVAL);
    const request = {
      runId: (await run(held.context)).id,
      stepId: "approve",
      decision: "approved" as const,
      decidedBy: "alice",
    };

    assert.deepEqual(
      await held.engine.decideWaitStep({
        ...request,
        organizationId: randomUUID(),
        mayDecide: () => true,
      }),
      { status: "run_not_found" },
    );
    assert.deepEqual(
      await held.engine.decideWaitStep({
        ...request,
        organizationId: "org-1",
        mayDecide: () => false,
      }),
      { status: "forbidden" },
    );
    assert.deepEqual(await statuses(held), ["running", "pending"]);
  });

  it("still waits after a restart and continues when answered", async () => {
    const held = await harness(APPROVAL);
    await held.engine.stop();
    const second = held.start();
    await later(held, HOUR, second.engine);

    assert.deepEqual(await answer(held, "approved", "alice", second.engine), {
      status: "succeeded",
    });
    await drain(second.engine);
    assert.equal((await run(held.context)).status, "succeeded");
    assert.equal(held.sent.length, 1);
  });

  it("is skipped by a false condition", async () => {
    const held = await harness(
      stepsDocument(`  - id: approve
    if: \${{ paseo.prompt == 'never' }}
    wait:
      approval: {}
  - id: apply
    request:
      method: POST
      url: https://service.example/apply
`),
    );

    assert.equal((await run(held.context)).status, "succeeded");
    assert.equal(held.sent.length, 1);
    assert.deepEqual(await statuses(held), ["skipped", "succeeded"]);
  });
});

describe("wait output", () => {
  it.each([
    { wait: "approval", message: "Ship it?" },
    { wait: "delay", until: "2026-01-01T00:00:00.000Z" },
    { decision: "approved", decided_by: "alice", decisionId: "d" },
  ])("is not read as a script's result: %o", (output) => {
    assert.equal(readScriptStepResult(output), undefined);
    assert.equal(readScriptStepHandle(output), undefined);
    assert.deepEqual(memberStepOutput(output), output);
  });
});

describe("the step decision endpoint", () => {
  async function api(held: Harness, scopes: readonly string[], allowed: readonly string[] | null) {
    const unused = () => Promise.reject(new Error("not used by a decision"));
    const operations = createPublicOperations(
      createDatabasePublicOperationRepository(held.context.database),
      {
        decideWaitStep: (request) => held.engine.decideWaitStep(request),
        configurationForProject: () => {
          throw new Error("not used by a decision");
        },
        validateBundleForOrganization: unused,
        dispatchManualEvent: unused,
      },
    );
    const authenticator: OperationAuthenticator = {
      reauthorize: () => Promise.resolve(true),
      authorize: (_request, scope) =>
        Promise.resolve(
          scopes.includes(scope)
            ? {
                status: "authorized",
                access: {
                  kind: "apiKey",
                  credentialId: "key",
                  organizationId: "org-1",
                  scopes: [scope],
                  allowedTriggers: allowed,
                },
              }
            : { status: "forbidden" },
        ),
    };
    const handler = createPublicApi({ status: "enabled", authenticator }, operations);
    const runId = (await run(held.context)).id;
    return async (stepId = "approve", run_ = runId) => {
      const response = await handler.handle(
        new Request(`https://hub.test/api/v1/runs/${run_}/steps/${stepId}/decision`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ decision: "approved" }),
        }),
      );
      return response.status;
    };
  }

  it("approves once, then reports that nothing is waiting", async () => {
    const held = await harness(APPROVAL);
    const decide = await api(held, ["runs:dispatch"], null);

    assert.equal(await decide("missing"), 404);
    assert.equal(await decide("approve", randomUUID()), 404);
    assert.equal(await decide(), 200);
    assert.equal(await decide(), 409);
  });

  it("needs the dispatch scope", async () => {
    const held = await harness(APPROVAL);
    const decide = await api(held, ["runs:read"], null);

    assert.equal(await decide(), 403);
    assert.deepEqual(await statuses(held), ["running", "pending"]);
  });

  it("hides a run whose trigger the key may not use", async () => {
    const held = await harness(APPROVAL);
    const decide = await api(held, ["runs:dispatch"], ["another"]);

    assert.equal(await decide(), 404);
    assert.deepEqual(await statuses(held), ["running", "pending"]);
  });
});

describe("delay steps in the durable workflow engine", () => {
  it("completes once the delay has passed and not before", async () => {
    const held = await harness(DELAY);
    await later(held, 10 * 60 * SECOND - 5 * SECOND);

    assert.deepEqual(await statuses(held), ["running", "pending"]);
    assert.equal(held.sent.length, 0);

    await later(held, 10 * SECOND);
    assert.equal((await run(held.context)).status, "succeeded");
    assert.equal(held.sent.length, 1);
  });

  it("finishes a delay that passed while Hub was down", async () => {
    const held = await harness(DELAY);
    await held.engine.stop();
    const second = held.start();
    await later(held, 10 * 60 * SECOND + SECOND, second.engine);

    assert.equal((await run(held.context)).status, "succeeded");
    assert.equal(held.sent.length, 1);
  });

  it("is cut off by the whole run's deadline", async () => {
    const held = await harness(`max_runtime: 5m${DELAY}`);
    await later(held, 6 * 60 * SECOND);

    assert.deepEqual(await outcome(held), {
      status: "timed_out",
      failureReason: "whole_run_timeout",
    });
    assert.equal(held.sent.length, 0);
  });
});
