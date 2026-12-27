import assert from "node:assert/strict";
import { readOfflineMark } from "../daemons/offline-mark.js";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { compiledConfigurationHash, type CompiledHubConfig } from "../config/compiler.js";
import { FakeClock, FakeTerminalDaemon } from "../daemons/test-utils/fake-terminal-daemon.js";
import { FakeWorkspaceDaemon } from "../daemons/test-utils/fake-workspace-daemon.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { createScriptStepRunner } from "../daemons/terminals/script.js";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import type { Database, DurableProviderEvent, TriggerRunRecord } from "../db/types.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { compileTriggerDocument } from "../triggers/configuration/index.js";
import type { AcceptedTriggerProviderMatch, TriggerProvider } from "../triggers/index.js";
import { parseInvocation } from "../triggers/invocation.js";
import { createDurableWorkflowHandler } from "../workflows/engine.js";
import { worktreeWorkspaceId } from "./runtime.js";

const DAEMON = "00000000-0000-4000-8000-0000000000a1";
const REPOSITORY = "/workspace/webapp";

const DOCUMENT = `
name: deploy
on:
  github.notification:
    filters:
      repo: acme/webapp
      reason: review_requested
target:
  daemon: devbox
  cwd: /workspace/webapp
  worktree:
    mode: branch-off
    newBranch: hub/\${{ paseo.execution.id }}
    base: main
steps:
  - id: prepare
    script: ./prepare.sh
    max_runtime: 10m
  - id: check
    script: ./check.sh
    max_runtime: 10m
`;

const MANUAL_EVENT = {
  manual: { actor: "alice", input: "ship it", trigger: "deploy", delivery_id: "d-1" },
};

interface Fixture {
  database: Database;
  entitlements: EntitlementsService;
  configuration: CompiledHubConfig;
  provider: TriggerProvider;
  trigger: DurableProviderEvent;
  receiptId: string;
}

async function fixture(
  document = DOCUMENT,
  startedByUserId?: string,
  daemonId = DAEMON,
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

const NO_WAIT = { sleep: async () => undefined, random: () => 0 };

/** A daemon which runs each script at once and keeps track of its worktrees. */
function daemons() {
  const terminals = new FakeTerminalDaemon();
  const workspaces = new FakeWorkspaceDaemon();
  const clock = new FakeClock();
  terminals.onCreate = (terminal) => {
    terminals.print("ok", terminal);
    terminals.exit(0, terminal);
  };
  return { terminals, workspaces, clock };
}

async function started(
  document = DOCUMENT,
  daemon = daemons(),
  permissions = ["hub.execute", "workspace.read", "workspace.write", "workspace.manage"],
  dispatchableDaemonIds?: () => readonly string[],
) {
  const context = await fixture(document);
  let offset = 0;
  const intents: LaunchMachineIntent[] = [];
  const engineFor = () =>
    createDurableWorkflowHandler({
      retry: NO_WAIT,
      database: context.database,
      entitlements: context.entitlements,
      providers: [context.provider],
      now: () => new Date(Date.now() + offset),
      scriptRunner: createScriptStepRunner(
        () => ({ terminals: daemon.terminals.client }),
        daemon.clock,
        NO_WAIT,
      ),
      daemonConnection: () => ({ workspaces: daemon.workspaces.client, permissions }),
      ...(dispatchableDaemonIds === undefined ? {} : { dispatchableDaemonIds }),
      dispatchLaunchMachineIntent: async (intent) => {
        intents.push(intent);
      },
    });
  let { handler, engine } = engineFor();
  await handler(context.trigger);
  const advance = async (milliseconds = 5_000) => {
    offset += milliseconds;
    await engine.processAvailable();
  };
  return {
    context,
    ...daemon,
    intents,
    advance,
    get engine() {
      return engine;
    },
    async restart() {
      await engine.stop();
      ({ engine } = engineFor());
    },
    /** Processes wakeups until the condition holds. */
    async until(condition: () => boolean | Promise<boolean>) {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        await advance(2_500);
        if (await condition()) return;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      throw new Error("the condition never held");
    },
  };
}

async function onlyRun(context: Fixture): Promise<TriggerRunRecord> {
  const [run] = await context.database.findTriggerRunsByProviderEventReceiptId(context.receiptId);
  assert.ok(run);
  return run;
}

async function record(context: Fixture) {
  const run = await onlyRun(context);
  return context.database.runWorkspaces.find(run.id);
}

const ended = async (context: Fixture) => (await onlyRun(context)).status !== "running";
const archived = async (context: Fixture) => (await record(context))?.archivedAt !== undefined;

async function reason(context: Fixture): Promise<string | null | undefined> {
  const run = await onlyRun(context);
  const steps = await context.database.listWorkflowStepRunsForTriggerRun(run.id);
  return steps.find((step) => step.failureReason !== null)?.failureReason;
}

describe("a run with its own worktree", () => {
  it("makes one worktree, runs every script in its workspace, and removes it", async () => {
    const run = await started();
    await run.until(() => archived(run.context));

    const { id, status } = await onlyRun(run.context);
    assert.equal(status, "succeeded");
    const workspaceId = worktreeWorkspaceId(id);
    const [create, ...others] = run.workspaces.sent("workspace.create.request");
    assert.equal(others.length, 0);
    assert.deepEqual(create?.["source"], {
      kind: "worktree",
      cwd: REPOSITORY,
      action: "branch-off",
      baseBranch: "main",
      branchName: `hub/${id}`,
    });
    assert.deepEqual(
      run.terminals.created.map(({ cwd }) => cwd),
      [`/daemon/worktrees/${workspaceId}`, `/daemon/worktrees/${workspaceId}`],
    );
    assert.deepEqual(
      run.terminals.requests
        .filter((request) => request["type"] === "create_terminal_request")
        .map((request) => request["workspaceId"]),
      [workspaceId, workspaceId],
    );
    assert.equal(run.workspaces.worktrees.size, 0);
    await run.engine.stop();
  });

  it("notes on the first step that its daemon is offline, before there is a worktree", async () => {
    const run = await started(DOCUMENT, daemons(), undefined, () => []);
    await run.advance();

    const { id } = await onlyRun(run.context);
    const [step] = await run.context.database.listWorkflowStepRunsForTriggerRun(id);
    assert.equal(readOfflineMark(step?.output)?.daemons.length, 1);
    assert.equal(run.workspaces.sent("workspace.create.request").length, 0);
    await run.engine.stop();
  });

  it("waits for setup before the first step", async () => {
    const daemon = daemons();
    daemon.workspaces.setup = { status: "running" };
    const run = await started(DOCUMENT, daemon);
    await run.advance();
    await run.advance();
    assert.equal(run.terminals.created.length, 0);

    daemon.workspaces.setup = { status: "completed" };
    await run.until(() => ended(run.context));
    assert.equal(run.terminals.created.length, 2);
    await run.engine.stop();
  });

  for (const [name, setup, expected] of [
    ["fails", { status: "failed", error: "setup: exit 7" }, /setup: exit 7/u],
    ["is blocked", { status: "blocked" }, /Worktree setup blocked/u],
    ["is forgotten", { status: "unknown" }, /daemon may have restarted/u],
  ] as const) {
    it(`fails the run before any step when setup ${name}, and removes the worktree`, async () => {
      const daemon = daemons();
      daemon.workspaces.setup = setup;
      const run = await started(DOCUMENT, daemon);
      await run.until(() => archived(run.context));

      assert.equal((await onlyRun(run.context)).status, "failed");
      assert.match(String(await reason(run.context)), expected);
      assert.equal(run.terminals.created.length, 0);
      assert.equal(run.workspaces.worktrees.size, 0);
      await run.engine.stop();
    });
  }

  it("gives up on setup which does not finish", async () => {
    const daemon = daemons();
    daemon.workspaces.setup = { status: "running" };
    const run = await started(DOCUMENT, daemon);
    await run.advance();
    await run.advance(16 * 60_000);
    await run.until(() => archived(run.context));

    assert.match(String(await reason(run.context)), /did not finish within 15 minutes/u);
    assert.equal(run.workspaces.worktrees.size, 0);
    await run.engine.stop();
  });

  it("fails before any step without the permission, naming the command", async () => {
    const run = await started(DOCUMENT, daemons(), ["hub.execute", "workspace.read"]);
    await run.until(() => ended(run.context));

    assert.match(String(await reason(run.context)), /permissions grant workspace\.manage/u);
    assert.equal(run.workspaces.sent("workspace.create.request").length, 0);
    await run.engine.stop();
  });

  it("asks again after a lost reply and gets the same worktree", async () => {
    const daemon = daemons();
    daemon.workspaces.silent.add("workspace.create.request");
    const run = await started(DOCUMENT, daemon);
    await run.advance();
    assert.equal(daemon.workspaces.worktrees.size, 1);

    daemon.workspaces.silent.clear();
    await run.until(() => archived(run.context));
    assert.equal((await onlyRun(run.context)).status, "succeeded");
    assert.equal(daemon.workspaces.worktrees.size, 0);
    await run.engine.stop();
  });

  it("removes a worktree whose path it never learned when the run is stopped", async () => {
    const daemon = daemons();
    daemon.workspaces.silent.add("workspace.create.request");
    const run = await started(DOCUMENT, daemon);
    await run.advance();
    const { id } = await onlyRun(run.context);

    await run.engine.stopRun({ organizationId: "org-1", userId: "user-1", role: "owner" }, id);
    await run.until(() => archived(run.context));
    assert.equal(daemon.workspaces.worktrees.size, 0);
    await run.engine.stop();
  });

  it("retries a removal the daemon refused, after a Hub restart", async () => {
    const daemon = daemons();
    daemon.workspaces.removeError = "busy";
    const run = await started(DOCUMENT, daemon);
    await run.until(() => ended(run.context));
    await run.restart();
    assert.equal(daemon.workspaces.worktrees.size, 1);

    daemon.workspaces.removeError = undefined;
    await run.engine.sweepScriptTerminals(DAEMON);
    assert.ok(await archived(run.context));
    assert.equal(daemon.workspaces.worktrees.size, 0);
    await run.engine.stop();
  });

  it("carries on with the same worktree after a Hub restart during setup", async () => {
    const daemon = daemons();
    daemon.workspaces.setup = { status: "running" };
    const run = await started(DOCUMENT, daemon);
    await run.advance();
    await run.restart();

    daemon.workspaces.setup = { status: "completed" };
    await run.until(() => archived(run.context));
    assert.equal((await onlyRun(run.context)).status, "succeeded");
    assert.equal(daemon.workspaces.sent("workspace.create.request").length, 1);
    assert.equal(daemon.workspaces.worktrees.size, 0);
    await run.engine.stop();
  });

  it("removes the worktree of a run which failed halfway", async () => {
    const daemon = daemons();
    daemon.terminals.onCreate = (terminal) => daemon.terminals.exit(1, terminal);
    const run = await started(DOCUMENT, daemon);
    await run.until(() => archived(run.context));

    assert.equal((await onlyRun(run.context)).status, "failed");
    assert.equal(daemon.workspaces.worktrees.size, 0);
    await run.engine.stop();
  });

  it("reports a worktree the daemon no longer has, and does not make another", async () => {
    const daemon = daemons();
    daemon.terminals.createError = "Workspace not found";
    const run = await started(DOCUMENT, daemon);
    await run.until(() => ended(run.context));

    assert.match(String(await reason(run.context)), /^worktree_missing/u);
    assert.equal(daemon.workspaces.sent("workspace.create.request").length, 1);
    await run.engine.stop();
  });

  it("runs an agent in the worktree and keeps it when the agent is not archived", async () => {
    const run = await started(`${DOCUMENT}  - id: fix
    agent:
      provider: claude
      mode: default
    prompt: fix it
    max_runtime: 10m
    idle_timeout: 5m
    auto_archive: false
`);
    await run.until(() => run.intents.length === 1);
    const { id } = await onlyRun(run.context);
    const [intent] = run.intents;
    assert.equal(intent?.environment.cwd, `/daemon/worktrees/${worktreeWorkspaceId(id)}`);
    assert.equal(intent?.environment.worktree, undefined);

    await run.engine.stopRun({ organizationId: "org-1", userId: "user-1", role: "owner" }, id);
    await run.until(async () => (await record(run.context))?.keptAt !== undefined);
    assert.equal(run.workspaces.worktrees.size, 1);
    await run.engine.stop();
  });
});
