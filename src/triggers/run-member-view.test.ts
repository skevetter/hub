import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { AuthServer } from "../auth/server.js";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import type { Database } from "../db/types.js";
import { readRunProgressSettings } from "../run-progress/settings.js";
import { acceptingAgentValidator } from "../test-utils/agent-validator.js";
import { TriggerDashboard } from "./dashboard.js";

const NOW = new Date("2026-11-16T12:00:00.000Z");
const SENTINEL = {
  scriptOutput: "SENTINEL-SCRIPT-OUTPUT",
  scriptFailure: "SENTINEL-SCRIPT-FAILURE",
  runFailure: "SENTINEL-RUN-FAILURE",
  stepEvent: "SENTINEL-STEP-EVENT-FAILURE",
  turnEvent: "SENTINEL-TURN-EVENT-ERROR",
  runEvent: "SENTINEL-RUN-EVENT-FAILURE",
  canceled: "SENTINEL-TURN-CANCELED-REASON",
};
const AGENT_OUTPUT = "AGENT-RESULT-STAYS-VISIBLE";
const EVENT_TEXT = "EVENT-TEXT-STAYS-VISIBLE";

const memberships = (["owner", "admin", "member"] as const).map((role) => ({
  userId: `user-${role}`,
  organizationId: "one",
  organizationName: "one",
  organizationSlug: "one",
  membershipId: `membership-${role}`,
  role,
}));

function authFor(userId: string): AuthServer {
  return {
    handle: async () => new Response(),
    resources: async () => {
      throw new Error("unused");
    },
    resolveOrganizationAccess: async () => {
      throw new Error("unused");
    },
    resolveAccount: async () => ({
      account: { id: userId, name: userId, email: `${userId}@example.test` },
      session: { id: "session", activeOrganizationId: "one" },
      isInstanceOperator: false,
    }),
    rejectCookieMutation: () => undefined,
    close: async () => undefined,
  };
}

const request = new Request("https://hub.test/o/one/activity");

async function seedRun(database: Database, projectId: string) {
  const revision = await database.insertProjectConfigurationRevision({
    projectId,
    sourceKind: "manual",
    sourceEvidence: {},
    normalizedConfiguration: { environments: [], triggers: [] },
    contentHash: randomUUID(),
  });
  await database.activateProjectConfigurationRevision(projectId, revision.id, []);
  const receipt = await database.persistManualEvent({
    organizationId: "one",
    projectId,
    deliveryId: randomUUID(),
    source: "slack.mention",
    payload: {},
    receivedAt: NOW,
  });
  if (receipt.status !== "accepted") throw new Error("receipt rejected");
  const { run } = await database.createAcceptedTriggerRun({
    organizationId: "one",
    projectId,
    configurationRevisionId: revision.id,
    providerEventReceiptId: receipt.event.providerEventReceiptId,
    configuredTriggerName: "Review",
    prompt: EVENT_TEXT,
    inputs: {},
    triggerContext: {},
    outputContext: {},
    deadlineAt: new Date(Date.now() + 3_600_000),
    stepIds: ["build", "review"],
  });
  return run;
}

async function finishSteps(database: Database, run: Awaited<ReturnType<typeof seedRun>>) {
  const [script, agent] = await database.listWorkflowStepRunsForTriggerRun(run.id);
  if (script === undefined || agent === undefined) throw new Error("steps missing");
  await database.startWorkflowScriptStep({
    stepRunId: script.id,
    startedAt: NOW,
    deadlineAt: new Date(Date.now() + 60_000),
  });
  await database.updateWorkflowScriptStep(script.id, {
    status: "failed",
    output: { exit_code: 2, output_tail: SENTINEL.scriptOutput, truncated: false },
    failureReason: `script failed: ${SENTINEL.scriptFailure}`,
    at: NOW,
  });
  const execution = await database.insertAgentExecution({
    organizationId: "one",
    projectId: run.projectId,
    machineId: null,
    triggerContext: {},
    outputContext: {},
    configurationRevisionId: run.configurationRevisionId,
    workflowStepRunId: agent.id,
  });
  await database.linkWorkflowStepRunExecution(agent.id, execution.id);
  await database.completeWorkflowAgentExecution({
    executionId: execution.id,
    executionStatus: "succeeded",
    stepStatus: "succeeded",
    stepOutput: { completion: "inferred_from_turn_end", output: AGENT_OUTPUT },
  });
  await database.failWorkflowRun(run.id, "failed", `step text: ${SENTINEL.runFailure}`);
}

async function appendEvents(database: Database, runId: string) {
  const events = [
    { kind: "step_finished", stepId: "build", data: failedStep(SENTINEL.stepEvent) },
    { kind: "turn_failed", stepId: "review", data: { error: SENTINEL.turnEvent } },
    { kind: "turn_canceled", stepId: "review", data: { reason: SENTINEL.canceled } },
    { kind: "run_finished", stepId: "", data: failedRun(SENTINEL.runEvent) },
  ] as const;
  for (const event of events) {
    const result = await database.appendRunTimelineEvent({
      triggerRunId: runId,
      organizationId: "one",
      kind: event.kind,
      stepId: event.stepId,
      origin: "captured",
      at: NOW,
      data: event.data,
      maxEvents: 100,
    });
    if (result === undefined || !("seq" in result)) throw new Error("event not appended");
  }
}

const failedStep = (failure: string) => ({
  status: "failed",
  durationMs: 5,
  exitCode: 2,
  failure,
});
const failedRun = (failure: string) => ({
  status: "failed",
  durationMs: 9,
  stepRowsOmitted: 0,
  failure,
});

describe("run output by role", async () => {
  const database = await createTestDatabase({ memberships });
  let runId = "";

  beforeAll(async () => {
    const project = await database.createProject({
      organizationId: "one",
      name: "Runtime",
      slug: "runtime",
      createdByUserId: null,
    });
    const run = await seedRun(database, project.id);
    runId = run.id;
    await finishSteps(database, run);
    await appendEvents(database, run.id);
  });

  const dashboardFor = (role: string) =>
    new TriggerDashboard(database, authFor(`user-${role}`), acceptingAgentValidator(), {
      now: () => NOW,
      runProgress: readRunProgressSettings({ PASEO_HUB_RUN_TIMELINE: "true" }),
    });

  async function views(role: string) {
    const dashboard = dashboardFor(role);
    const snapshot = await dashboard.runDetail(request, "one", runId);
    return {
      snapshot,
      detail: JSON.stringify(snapshot),
      events: JSON.stringify(await dashboard.runEvents(request, "one", runId, 0)),
    };
  }

  it.each(["owner", "admin"])("gives %s the script output and the failure text", async (role) => {
    const { detail, events } = await views(role);
    for (const text of [SENTINEL.scriptOutput, SENTINEL.scriptFailure, SENTINEL.runFailure]) {
      expect(detail).toContain(text);
    }
    for (const text of [
      SENTINEL.stepEvent,
      SENTINEL.runEvent,
      SENTINEL.turnEvent,
      SENTINEL.canceled,
    ]) {
      expect(detail).toContain(text);
      expect(events).toContain(text);
    }
  });

  it("keeps script output and failure text out of the run detail for a member", async () => {
    const { detail, snapshot } = await views("member");
    for (const text of Object.values(SENTINEL)) expect(detail, text).not.toContain(text);
    expect(snapshot?.steps[0]?.output).toStrictEqual({
      exit_code: 2,
      output_tail: "",
      truncated: false,
      output_hidden: true,
    });
    expect(snapshot?.steps[0]?.failureReason).toBe("the run failed");
  });

  it("keeps free text out of the timeline pages for a member", async () => {
    const { events, detail } = await views("member");
    for (const text of [
      SENTINEL.stepEvent,
      SENTINEL.turnEvent,
      SENTINEL.runEvent,
      SENTINEL.canceled,
    ]) {
      expect(events, text).not.toContain(text);
      expect(detail, text).not.toContain(text);
    }
    expect(events).toContain('"exitCode":2');
    expect(events).toContain("the run failed");
    expect(events).toContain("the agent run failed");
    expect(detail).toContain("the agent run failed");
    expect(events).toContain("the turn was canceled");
  });

  it("leaves an agent's output and the event text visible to a member", async () => {
    const { detail } = await views("member");
    expect(detail).toContain(AGENT_OUTPUT);
    expect(detail).toContain(EVENT_TEXT);
  });
});
