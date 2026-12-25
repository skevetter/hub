import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it, vi } from "vitest";
import type { AuthServer } from "../auth/server.js";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import type { Database } from "../db/types.js";
import { parseCompiledHubConfig } from "../config/compiler.js";
import { buildLaunchMachineIntent } from "../dispatcher/index.js";
import { acceptingAgentValidator } from "../test-utils/agent-validator.js";
import {
  enrollTestDaemon,
  TEST_DAEMON_ID,
  TEST_DAEMON_SLUG,
} from "../test-utils/project-configuration.js";
import { OrganizationTriggerStore } from "../triggers/store.js";
import { compileTriggerDocument } from "../triggers/configuration/index.js";
import { matchTriggers } from "../triggers/github/match.js";
import { SLACK_REQUIRED_BOT_SCOPES } from "../providers/slack/client.js";
import { HomeDashboard } from "./dashboard.js";
import { thingsToTry } from "./things-to-try.js";

const NOW = new Date("2026-09-21T12:00:00.000Z");
const APPS_CONFIGURED = () => true;
const request = new Request("https://hub.test/o/acme/home");

describe("home read model", () => {
  it("describes a fresh organization as nothing connected and nothing run", async () => {
    const database = await memberDatabase({ slack: false });
    const snapshot = await new HomeDashboard(database, accountAuth(), APPS_CONFIGURED, {
      now: () => NOW,
    }).snapshot(request, "acme");

    assert.equal(snapshot.appsConfigured, true);
    assert.deepEqual(snapshot.connections, []);
    assert.deepEqual(snapshot.daemons, []);
    assert.deepEqual(snapshot.triggers, []);
    assert.deepEqual(snapshot.triggerRuns, []);
    assert.deepEqual(snapshot.runs, []);
    assert.equal(snapshot.windowDays, 7);
  });

  it("reads daemons with whether they can run agents, triggers with their event, and the newest run with the agent that ran", async () => {
    const database = await memberDatabase();
    await enrollTestDaemon(database, "org-1");
    await enrollConnectedOnlyDaemon(database);
    await database.setDaemonPresence(TEST_DAEMON_ID, "connected");
    const trigger = await new OrganizationTriggerStore(
      database,
      "org-1",
      acceptingAgentValidator(),
    ).save({ yaml: triggerYaml, userId: "user-1" });
    await recordRun(database, trigger.runtimeProjectId, "first", {
      status: "succeeded",
      ageMs: 120_000,
    });
    await recordRun(database, trigger.runtimeProjectId, "second", {
      status: "failed",
      ageMs: 60_000,
    });

    const snapshot = await new HomeDashboard(database, accountAuth(), APPS_CONFIGURED, {
      now: () => NOW,
    }).snapshot(request, "acme");

    assert.deepEqual(snapshot.connections, [
      { provider: "slack", slug: "acme-slack", label: "Acme Slack", needsAuthorization: true },
    ]);
    assert.deepEqual(snapshot.daemons, [
      { id: TEST_DAEMON_ID, slug: TEST_DAEMON_SLUG, presence: "connected", canExecute: true },
      { id: CONNECTED_ONLY_DAEMON_ID, slug: "laptop", presence: "offline", canExecute: false },
    ]);
    assert.deepEqual(snapshot.triggers, [
      { id: trigger.id, name: "manual-task", event: "manual.run", enabled: true },
    ]);
    assert.deepEqual(
      snapshot.runs.map(({ triggerName, provider, source, status, agent }) => ({
        triggerName,
        provider,
        source,
        status,
        agent,
      })),
      [
        {
          triggerName: "manual-task",
          provider: "manual",
          source: "manual.run",
          status: "failed",
          agent: { provider: "codex", model: "gpt-5.4" },
        },
        {
          triggerName: "manual-task",
          provider: "manual",
          source: "manual.run",
          status: "succeeded",
          agent: { provider: "codex", model: "gpt-5.4" },
        },
      ],
    );
    assert.deepEqual(
      snapshot.triggerRuns.map(({ total, failed, latest }) => [total, failed, latest?.status]),
      [[2, 1, "failed"]],
    );
  });

  it("reads the event of a trigger written as steps, which the form can now edit", async () => {
    const database = await memberDatabase();
    await enrollTestDaemon(database, "org-1");
    const stepsYaml = `name: two-steps
on:
  manual.run: {}
target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
steps:
  - id: plan
    agent: { provider: codex, mode: full-access }
    prompt: Plan it
  - id: build
    agent: { provider: codex, mode: full-access }
    prompt: Build it
`;
    await new OrganizationTriggerStore(database, "org-1", acceptingAgentValidator()).save({
      yaml: stepsYaml,
      userId: "user-1",
    });

    const snapshot = await new HomeDashboard(database, accountAuth(), APPS_CONFIGURED, {
      now: () => NOW,
    }).snapshot(request, "acme");

    assert.deepEqual(
      snapshot.triggers.map(({ name, event }) => [name, event]),
      [["two-steps", "manual.run"]],
    );
  });

  it("reads every trigger's revision in one statement, however many triggers there are", async () => {
    const database = await memberDatabase();
    await enrollTestDaemon(database, "org-1");
    const store = new OrganizationTriggerStore(database, "org-1", acceptingAgentValidator());
    for (const name of ["a", "b", "c", "d", "e"])
      await store.save({
        yaml: triggerYaml.replace("manual-task", `task-${name}`),
        userId: "user-1",
      });
    const reads = {
      perTriggerRevision: vi.spyOn(database, "findOrganizationTriggerRevision"),
      allRevisions: vi.spyOn(database, "listActiveOrganizationTriggerRevisions"),
      triggers: vi.spyOn(database, "listOrganizationTriggers"),
      summaries: vi.spyOn(database, "summarizeTriggerRuns"),
    };

    const snapshot = await new HomeDashboard(database, accountAuth(), APPS_CONFIGURED, {
      now: () => NOW,
    }).snapshot(request, "acme");

    assert.deepEqual(
      snapshot.triggers.map(({ name, event }) => [name, event]),
      ["a", "b", "c", "d", "e"].map((name) => [`task-${name}`, "manual.run"]),
    );
    assert.equal(reads.perTriggerRevision.mock.calls.length, 0);
    assert.equal(reads.allRevisions.mock.calls.length, 1);
    assert.equal(reads.triggers.mock.calls.length, 1);
    assert.equal(reads.summaries.mock.calls.length, 1);
  });

  it("names a run after its trigger, not after the event within the trigger that started it", async () => {
    const database = await memberDatabase();
    await enrollTestDaemon(database, "org-1");
    const trigger = await new OrganizationTriggerStore(
      database,
      "org-1",
      acceptingAgentValidator(),
    ).save({ yaml: scheduledTriggerYaml, userId: "user-1" });
    await recordRun(database, trigger.runtimeProjectId, "tick", {
      status: "succeeded",
      ageMs: 60_000,
      event: "schedule.tick",
    });

    const snapshot = await new HomeDashboard(database, accountAuth(), APPS_CONFIGURED, {
      now: () => NOW,
    }).snapshot(request, "acme");

    assert.deepEqual(
      snapshot.runs.map(({ triggerName }) => triggerName),
      ["manual-task"],
    );
  });

  it("summarizes each trigger's runs in the window and keeps how its newest run ended", async () => {
    const database = await memberDatabase();
    await enrollTestDaemon(database, "org-1");
    const trigger = await new OrganizationTriggerStore(
      database,
      "org-1",
      acceptingAgentValidator(),
    ).save({ yaml: triggerYaml, userId: "user-1" });
    const hour = 3_600_000;
    await recordRun(database, trigger.runtimeProjectId, "hour", {
      status: "succeeded",
      ageMs: hour,
    });
    await recordRun(database, trigger.runtimeProjectId, "two-hours", {
      status: "failed",
      ageMs: 2 * hour,
    });
    await recordRun(database, trigger.runtimeProjectId, "three-days", {
      status: "succeeded",
      ageMs: 72 * hour,
    });
    await recordRun(database, trigger.runtimeProjectId, "forty-days", {
      status: "succeeded",
      ageMs: 960 * hour,
    });

    const snapshot = await new HomeDashboard(database, accountAuth(), APPS_CONFIGURED, {
      now: () => NOW,
    }).snapshot(request, "acme");

    assert.deepEqual(
      snapshot.triggerRuns.map(({ triggerId, total, failed, latest }) => ({
        triggerId,
        total,
        failed,
        latest: latest && { status: latest.status, startedAt: latest.startedAt },
      })),
      [
        {
          triggerId: trigger.id,
          total: 3,
          failed: 1,
          latest: { status: "succeeded", startedAt: new Date(NOW.getTime() - hour).toISOString() },
        },
      ],
    );
  });

  it("reports a trigger that went quiet by how it last ended, with no runs in the window", async () => {
    const database = await memberDatabase();
    await enrollTestDaemon(database, "org-1");
    const trigger = await new OrganizationTriggerStore(
      database,
      "org-1",
      acceptingAgentValidator(),
    ).save({ yaml: triggerYaml, userId: "user-1" });
    await recordRun(database, trigger.runtimeProjectId, "long-ago", {
      status: "failed",
      ageMs: 960 * 3_600_000,
    });

    const snapshot = await new HomeDashboard(database, accountAuth(), APPS_CONFIGURED, {
      now: () => NOW,
    }).snapshot(request, "acme");

    assert.equal(snapshot.triggerRuns.length, 1);
    assert.deepEqual(
      { ...snapshot.triggerRuns[0], latest: snapshot.triggerRuns[0]?.latest?.status },
      { triggerId: trigger.id, total: 0, failed: 0, latest: "failed" },
    );
    assert.deepEqual(snapshot.runs, []);
  });

  it("lists a trigger that never ran with no run to show", async () => {
    const database = await memberDatabase();
    await enrollTestDaemon(database, "org-1");
    const trigger = await new OrganizationTriggerStore(
      database,
      "org-1",
      acceptingAgentValidator(),
    ).save({ yaml: triggerYaml, userId: "user-1" });

    const snapshot = await new HomeDashboard(database, accountAuth(), APPS_CONFIGURED, {
      now: () => NOW,
    }).snapshot(request, "acme");

    assert.deepEqual(snapshot.triggerRuns, [
      { triggerId: trigger.id, total: 0, failed: 0, latest: null },
    ]);
  });

  it("does not flag a connection whose grant covers what Hub needs", async () => {
    const database = await memberDatabase({ slackScopes: [...SLACK_REQUIRED_BOT_SCOPES] });
    const snapshot = await new HomeDashboard(database, accountAuth(), APPS_CONFIGURED, {
      now: () => NOW,
    }).snapshot(request, "acme");

    assert.deepEqual(
      snapshot.connections.map(({ needsAuthorization }) => needsAuthorization),
      [false],
    );
  });

  it("reports a reply output only when the stored trigger event grants it", async () => {
    const database = await memberDatabase();
    for (const [name, run] of [
      ["agent-reply", triggerYaml.slice(triggerYaml.indexOf("run:\n"))],
      [
        "script-no-reply",
        `run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  script: echo hello
`,
      ],
    ] as const) {
      const yaml = `name: ${name}
on:
  github.issue_comment_created:
    filters: { from_users: [octocat] }
${run}`;
      const compiled = compileTriggerDocument(yaml);
      await database.saveOrganizationTrigger({
        organizationId: "org-1",
        name,
        enabled: true,
        format: "single_run",
        yaml,
        normalizedConfiguration: {
          environments: [compiled.environment],
          triggers: compiled.events,
        },
        contentHash: compiled.authoredHash,
        sourceKind: "manual",
        sourceEvidence: {},
        createdByUserId: "user-1",
        routes: [],
      });
    }
    const snapshot = await new HomeDashboard(database, accountAuth(), APPS_CONFIGURED, {
      now: () => NOW,
    }).snapshot(request, "acme");
    assert.partialDeepStrictEqual(
      snapshot.triggers.find(({ name }) => name === "agent-reply"),
      {
        event: "github.issue_comment_created",
        commentEvents: [
          {
            on: "github.issue_comment_created",
            hasReplyOutput: true,
            commentPrefix: null,
          },
        ],
      },
    );
    assert.deepEqual(
      snapshot.triggers.find(({ name }) => name === "script-no-reply")?.commentEvents,
      [{ on: "github.issue_comment_created", hasReplyOutput: false, commentPrefix: null }],
    );
  });

  it("makes a copied comment match the real GitHub matcher and links to scoped triggers", async () => {
    const database = await memberDatabase({ github: true });
    const agent = triggerYaml.slice(triggerYaml.indexOf("run:\n"));
    const connections = [
      { provider: "github" as const, slug: "fixture", label: "Fixture", needsAuthorization: false },
      {
        provider: "linear" as const,
        slug: "linear",
        label: "Linear Fixture",
        needsAuthorization: false,
      },
    ];
    const dashboard = new HomeDashboard(database, accountAuth(), APPS_CONFIGURED, {
      now: () => NOW,
    });
    for (const [name, event, filters] of [
      [
        "review",
        "github.pull_request_comment_created",
        'from_users: ["*"], pattern: "/paseo", contains: "@hub"',
      ],
      [
        "team-review",
        "github.pull_request_comment_created",
        'from_users: ["octocat"], labels: ["review"]',
      ],
      ["linear-comment", "linear.comment_created", 'from_users: ["operator"], pattern: "/paseo"'],
    ]) {
      const yaml = `name: ${name}
on:
  ${event}:
    filters: { ${filters} }
${agent}`;
      const compiled = compileTriggerDocument(yaml);
      const saved = await database.saveOrganizationTrigger({
        organizationId: "org-1",
        name: compiled.authored.name,
        enabled: true,
        format: "single_run",
        yaml,
        normalizedConfiguration: {
          environments: [compiled.environment],
          triggers: compiled.events,
        },
        contentHash: compiled.authoredHash,
        sourceKind: "manual",
        sourceEvidence: {},
        createdByUserId: "user-1",
        routes: [],
      });
      const snapshot = await dashboard.snapshot(request, "acme");
      const surface = thingsToTry({
        ...snapshot,
        connections,
        triggers: snapshot.triggers.filter(({ id }) => id === saved.id),
      }).find(({ key }) => key === (name === "linear-comment" ? "linear" : "github"));
      assert.ok(surface);
      if (name === "review") {
        const body = surface.examples[0]?.prompt;
        assert.ok(body);
        assert.equal(
          matchTriggers(
            { triggers: compiled.events },
            {
              id: "delivery-1",
              type: "issue_comment",
              repo: "fixture/repo",
              repositoryId: 7,
              installationId: 42,
              createdAt: NOW.toISOString(),
              payload: {
                action: "created",
                issue: {
                  number: 12,
                  title: "Fixture change",
                  user: { login: "author" },
                  pull_request: {},
                },
                comment: { id: 123, body, user: { login: "octocat" } },
                sender: { login: "octocat" },
              },
            },
          ).length,
          1,
          body,
        );
      } else {
        assert.match(surface.where, /only starts for comments that match its filters/u);
        assert.equal(surface.next?.path, `triggers/${saved.id}`);
        assert.deepEqual(surface.examples, []);
      }
    }
  });

  it("reports no session facts while interactive sessions are off", async () => {
    const snapshot = await new HomeDashboard(
      await memberDatabase(),
      accountAuth(),
      APPS_CONFIGURED,
      {
        now: () => NOW,
      },
    ).snapshot(request, "acme");

    assert.equal(snapshot.sessionStarted, null);
  });

  it("reports that the reader has not started a session when no session exists", async () => {
    const snapshot = await new HomeDashboard(
      await memberDatabase(),
      accountAuth(),
      APPS_CONFIGURED,
      {
        now: () => NOW,
        interactiveSessions: true,
      },
    ).snapshot(request, "acme");
    assert.equal(snapshot.sessionStarted, false);
  });

  it.each([false, true])("reports the reader started a session (closed: %s)", async (closed) => {
    const dashboard = new HomeDashboard(await withSession(closed), accountAuth(), APPS_CONFIGURED, {
      now: () => NOW,
      interactiveSessions: true,
    });
    assert.equal((await dashboard.snapshot(request, "acme")).sessionStarted, true);
  });

  it("asks the provider registrations whether any app is configured, with the organization's bindings", async () => {
    const database = await memberDatabase();
    const seen: unknown[] = [];
    const snapshot = await new HomeDashboard(
      database,
      accountAuth(),
      (bindings) => {
        seen.push(bindings.slack.map(({ slug }) => slug));
        return false;
      },
      { now: () => NOW },
    ).snapshot(request, "acme");

    assert.equal(snapshot.appsConfigured, false);
    assert.deepEqual(seen, [["acme-slack"]]);
  });
});

const CONNECTED_ONLY_DAEMON_ID = "20000000-0000-4000-8000-000000000002";

async function withSession(closed: boolean): Promise<Database> {
  const database = await memberDatabase();
  const principal = { organizationId: "org-1", userId: "user-1", role: "owner" } as const;
  await enrollTestDaemon(database, principal.organizationId);
  await database.setDaemonPresence(TEST_DAEMON_ID, "connected");
  const profile = await database.saveSessionProfile({
    principal,
    id: null,
    version: null,
    daemonId: TEST_DAEMON_ID,
    name: "Profile",
    cwd: "/repo",
    worktree: null,
    provider: "codex",
    providerOptions: {},
    model: null,
    mode: null,
    thinkingOptionId: null,
    fullAccessAcknowledged: false,
    status: "active",
    now: NOW,
  });
  if (typeof profile === "string") throw new Error(profile);
  const started = await database.startInteractiveSession({
    principal,
    profileId: profile.id,
    profileVersion: profile.version,
    idempotencyKey: randomUUID(),
    message: "hello",
    participants: [],
    usage: { periodStart: NOW, limit: 1 },
    maxActivePerDaemon: 1,
    bodyCutoff: null,
    now: NOW,
  });
  assert.equal(started.status, "created");
  if (closed) {
    const result = await database.acceptInteractiveSessionCommand({
      principal,
      sessionId: started.session.id,
      generation: started.session.generation,
      idempotencyKey: randomUUID(),
      kind: "close",
      bodyCutoff: null,
      now: NOW,
    });
    assert.equal(result.status, "accepted");
  }
  return database;
}

async function memberDatabase({
  github = false,
  slack = true,
  slackScopes = ["app_mentions:read"],
}: { github?: boolean; slack?: boolean; slackScopes?: string[] } = {}): Promise<Database> {
  return createTestDatabase({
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
    githubConnections: github
      ? [
          {
            id: "0d6a1f37-52b8-4c49-9e1a-3b7c8d2f4e01",
            organizationId: "org-1",
            slug: "fixture",
            installationId: 42,
            accountId: "7",
            accountLogin: "Fixture",
            accountType: "Organization",
            status: "active",
            providerApplicationId: null,
          },
        ]
      : [],
    slackConnections: slack
      ? [
          {
            id: "1e7b2048-63c9-4d5a-8f2b-4c8d9e305f02",
            organizationId: "org-1",
            slug: "acme-slack",
            teamId: "T-ACME",
            teamName: "Acme Slack",
            botUserId: "UBOT",
            botAccessToken: "token",
            scopes: slackScopes,
            providerApplicationId: null,
          },
        ]
      : [],
  });
}

/** A daemon enrolled with the CLI's default answer of No to running Hub automations. */
async function enrollConnectedOnlyDaemon(database: Database): Promise<void> {
  await database.issueEnrollmentToken({
    id: "6d20759d-b81f-42a0-8470-91d2e385a417",
    verifier: "connected-only-verifier",
    organizationId: "org-1",
    expiresAt: new Date("2026-09-22T00:00:00.000Z"),
    consumedAt: null,
  });
  await database.enrollDaemon({
    tokenVerifier: "connected-only-verifier",
    daemonId: CONNECTED_ONLY_DAEMON_ID,
    idempotencyKey: "connected-only",
    suggestedSlug: "laptop",
    serverId: "server-2",
    daemonPublicKey: "public-key",
    credentialVerifier: "credential-verifier",
    permissions: [],
    now: new Date("2026-09-21T11:00:00.000Z"),
  });
}

interface RunOptions {
  status: "succeeded" | "failed";
  ageMs: number;
  event?: string;
}

async function recordRun(
  database: Database,
  projectId: string,
  deliveryId: string,
  { status, ageMs, event = "manual.run" }: RunOptions,
): Promise<void> {
  const revision = await database.findActiveProjectConfiguration(projectId);
  assert.ok(revision);
  const configured = parseCompiledHubConfig(revision.normalizedConfiguration).triggers.find(
    ({ on }) => on === event,
  );
  assert.ok(configured);
  const receipt = await database.persistManualEvent({
    organizationId: "org-1",
    projectId,
    deliveryId,
    source: "manual.run",
    payload: {},
    receivedAt: new Date(NOW.getTime() - ageMs),
  });
  assert.equal(receipt.status, "accepted");
  if (receipt.status !== "accepted") return;
  const { run } = await database.createAcceptedTriggerRun({
    organizationId: "org-1",
    projectId,
    configurationRevisionId: revision.id,
    providerEventReceiptId: receipt.event.providerEventReceiptId,
    configuredTriggerName: configured.name,
    prompt: "run it",
    inputs: {},
    triggerContext: {},
    outputContext: {},
    deadlineAt: new Date(NOW.getTime() + 3_600_000),
    stepIds: ["run"],
    createdAt: new Date(NOW.getTime() - ageMs),
  });
  await recordExecution(database, {
    projectId,
    revisionId: revision.id,
    runId: run.id,
    deliveryId,
  });
  if (status === "succeeded") await database.succeedTriggerRun(run.id);
  else await database.failWorkflowRun(run.id, "failed", "agent_interrupted", "run");
}

interface ExecutionOptions {
  projectId: string;
  revisionId: string;
  runId: string;
  deliveryId: string;
}

async function recordExecution(
  database: Database,
  { projectId, revisionId, runId }: ExecutionOptions,
): Promise<void> {
  const executionId = randomUUID();
  await database.createWorkflowStepExecution({
    triggerRunId: runId,
    stepId: "run",
    ordinal: 0,
    executionId,
    execution: {
      id: executionId,
      organizationId: "org-1",
      projectId,
      machineId: null,
      daemonId: TEST_DAEMON_ID,
      triggerContext: {},
      outputContext: {},
      configurationRevisionId: revisionId,
      deadlineAt: new Date(NOW.getTime() + 3_600_000),
      idleDeadlineAt: new Date(NOW.getTime() + 600_000),
      startedAt: new Date(NOW.getTime() - 30_000),
      launchIntent: buildLaunchMachineIntent({
        organizationId: "org-1",
        projectId,
        triggerRunId: runId,
        configurationRevisionId: revisionId,
        triggerName: "manual-task",
        environmentName: "target",
        environment: {
          kind: "daemon",
          daemonId: TEST_DAEMON_ID,
          authoredSlug: TEST_DAEMON_SLUG,
          cwd: "/workspace",
        },
        prompt: "run it",
        agent: { provider: "codex", model: "gpt-5.4", mode: "full-access" },
        allowOutputs: [],
        autoArchive: true,
        background: false,
        triggerContext: {},
        outputContext: {},
      }),
    },
  });
}

const triggerYaml = `name: manual-task
enabled: true
on:
  manual.run: {}
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, model: gpt-5.4, mode: full-access }
  prompt: Handle it
`;

/** A schedule declared before the manual event, so the schedule compiles under an internal name. */
const scheduledTriggerYaml = triggerYaml.replace(
  "on:\n",
  `on:
  schedule.tick:
    recurrence: { start: "2026-01-01T09:00:00", rule: "FREQ=DAILY", timezone: UTC }
`,
);

function accountAuth(): AuthServer {
  return {
    handle: () => Promise.resolve(new Response()),
    resources: () => Promise.reject(new Error("unused")),
    resolveOrganizationAccess: () => Promise.reject(new Error("unused")),
    resolveAccount: () =>
      Promise.resolve({
        session: { id: "session-1", activeOrganizationId: "org-1" },
        account: { id: "user-1", name: "User", email: "user@example.test" },
        isInstanceOperator: false,
      }),
    rejectCookieMutation: () => undefined,
    close: () => Promise.resolve(),
  };
}
