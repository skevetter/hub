import assert from "node:assert/strict";
import { afterEach, beforeAll, beforeEach, describe, it } from "vitest";
import { HubE2E } from "./harness/index.js";
import { prebuildPaseoArtifacts, resolvePaseoWorktree } from "./harness/source-paseo.js";
import { currentProjectConfigurationFiles } from "../test-utils/current-project-configuration.js";

const describeHubE2E = process.env["RUN_HUB_E2E"] === "1" ? describe : describe.skip;

describeHubE2E("Paseo Hub cross-repository contract", () => {
  let hub: HubE2E;

  beforeAll(async () => {
    await prebuildPaseoArtifacts(resolvePaseoWorktree());
  }, 600_000);

  beforeEach(async () => {
    hub = await HubE2E.start();
  }, 120_000);

  afterEach(async () => {
    const shutdown = await hub?.stop();
    assert.ok((shutdown?.durationMs ?? 0) < 10_000);
    assert.deepEqual(shutdown?.leakedProcesses ?? [], []);
  }, 120_000);

  it("continues a background conversation through session tools and restores its archived workspace", async () => {
    await hub.connect();
    await hub.daemonIsConnected();
    await hub.enableAgentContinuation();
    const first = await hub.runCapabilityTrigger("continuation-first", "one-thread");
    const firstResult = await hub.completedCapabilityRun(first.executionId);
    assert.equal(firstResult.replySucceeded, true);
    assert.equal(firstResult.duplicateRejected, true);
    await hub.launchWasBackground(first.executionId);
    await hub.sessionIdleWasAcknowledged(first.executionId);
    await hub.sessionIsArchived(first.executionId);
    const session = await hub.sessionEvidence(first.executionId);
    const second = await hub.runCapabilityTrigger("continuation-second", "one-thread");
    assert.equal(second.agentId, first.agentId);
    assert.deepEqual(await hub.sessionEvidence(second.executionId), session);
    const secondResult = await hub.completedCapabilityRun(second.executionId);
    assert.equal(secondResult.replySucceeded, true);
    assert.deepEqual(secondResult.outputContext, {
      provider: "discord",
      guildId: "guild-original",
      channelId: "channel-original",
      threadId: "one-thread",
      messageId: "continuation-second",
    });
    const separate = await hub.runCapabilityTrigger("continuation-separate", "another-thread");
    assert.notEqual(separate.agentId, first.agentId);
    await hub.completedCapabilityRun(separate.executionId);
  }, 120_000);

  it("connects the source-built daemon through an enrollment token", async () => {
    const enrollment = await hub.connect();
    await hub.daemonIsConnected();
    const providers = await hub.requestProviderSnapshot();

    assert.equal((await hub.status()).state, "connected");
    assert.ok(Array.isArray(providers["entries"]));
    assert.match(
      enrollment.daemonId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    await hub.disconnect();
  }, 120_000);

  it("delivers a long prompt through ordinary agent creation without enabling continuation", async () => {
    await hub.connect();
    await hub.daemonIsConnected();
    const prompt =
      "Deploy requested for phase-five-operator\n" +
      "Full request context. ".repeat(1_000) +
      "End.";
    await hub.installProductionConfiguration(prompt);
    const run = await hub.runManual("long-prompt", "requested");
    const completed = await hub.completedRun(run.executionId);
    assert.equal(completed.prompt, prompt);
    assert.equal(completed.status, "succeeded");
    const session = await hub.sessionEvidence(run.executionId);
    assert.equal(session.agentId, run.agentId);
  }, 120_000);

  it("validates and installs the exact authored bundle through the source-built CLI", async () => {
    await hub.connect();
    await hub.daemonIsConnected();

    const evidence = await hub.deployCurrentProjectBundleWithSourceCli();
    const expectedFiles = (await currentProjectConfigurationFiles()).toSorted((left, right) =>
      left.path.localeCompare(right.path),
    );
    const configuration = evidence.effectiveConfiguration;

    assert.deepEqual(evidence.dryRun, {
      projectSlug: "default",
      valid: true,
      workflows: 4,
      origin: evidence.origin,
    });
    assert.equal(evidence.revisionsAfterDryRun, evidence.revisionsBeforeDryRun);
    assert.equal(evidence.revisionsAfterInstall, evidence.revisionsBeforeDryRun + 1);
    assert.deepEqual(evidence.install, {
      projectSlug: "default",
      versionId: evidence.install["versionId"],
      version: evidence.revisionsAfterInstall,
      active: true,
      workflows: 4,
      origin: evidence.origin,
    });
    assert.deepEqual(evidence.authoredFiles, expectedFiles);
    assert.deepEqual(configuration.environments, [
      {
        name: "hub",
        cwd: "/workspace/hub",
        daemonId: configuration.environments[0]?.daemonId,
      },
      {
        name: "paseo",
        cwd: "/workspace/paseo",
        daemonId: configuration.environments[1]?.daemonId,
      },
    ]);
    assert.equal(configuration.slackWorkerEnvironment, "${{ values.selected_environment }}");
    assert.equal(configuration.slackAgentSelector, "${{ values.selected_agent }}");
    assert.deepEqual(configuration.codexOptions, {
      sandbox_workspace_write: {
        writable_roots: ["/var/cache/npm"],
        network_access: false,
      },
    });
    assert.deepEqual(configuration.classifierPartial, {
      kind: "partial",
      path: ".paseo/workflows/partials/classify.md",
      content:
        "Choose one configured repository environment and one complete named agent configuration.\n",
      contentHash: "dcfb1a4600e287c40ff4da4c38c98ac86a7f5508458b560dde9151aec03f6bf6",
    });
  }, 180_000);

  it("connects a real daemon and completes an isolated manual run without relay authority", async () => {
    const enrollment = await hub.connect();
    await hub.daemonIsConnected();
    const connected = await hub.status();
    const unrelatedAgent = await hub.createUnrelatedLocalAgent();
    await hub.installProductionConfiguration();

    const run = await hub.runManual("canonical-delivery", "payments");
    const completed = await hub.completedRun(run.executionId);
    const capabilityRun = await hub.runCapabilityTrigger("capability-delivery");
    const capability = await hub.completedCapabilityRun(capabilityRun.executionId);
    const denial = await hub.requestForbiddenOperation();

    assert.equal(connected.state, "connected");
    assert.deepEqual(completed, {
      prompt: "Deploy requested for phase-five-operator",
      output: "phase-five:requested",
      status: "succeeded",
      daemonId: enrollment.daemonId,
      agentId: run.agentId,
    });
    assert.deepEqual(capability, {
      reply: "phase-five:mcp-capability",
      outputContext: {
        provider: "discord",
        guildId: "guild-original",
        channelId: "channel-original",
        threadId: "thread-original",
        messageId: "message-original",
      },
      replySucceeded: true,
      duplicateRejected: true,
      secretCompletionEnvPresent: false,
    });
    assert.equal(await hub.isUnrelatedAgentVisible(unrelatedAgent), false);
    assert.deepEqual(denial, {
      type: "rpc_error",
      requestType: "daemon.get_status.request",
      code: "access_denied",
    });
    assert.deepEqual(hub.relayEvidence(), {
      enabled: false,
      configuredOptions: [],
    });
    assert.equal(hub.daemonAttemptedRelayConnection(), false);

    await hub.disconnect();
    assert.equal((await hub.status()).state, "not_connected");
  }, 120_000);

  it("replays a lost create response across reconnection without duplicating the daemon agent", async () => {
    const enrollment = await hub.connect();
    await hub.daemonIsConnected();
    await hub.installProductionConfiguration();
    const run = await hub.beginAmbiguousManualRun();

    assert.deepEqual(run.beforeRestart, {
      receipts: 1,
      executions: 1,
      status: "spawning",
      daemonId: enrollment.daemonId,
      agentId: null,
    });

    await hub.recoverAmbiguousManualRun(run.executionId);
    const recovery = await hub.replayEvidence(run.executionId, run.providerEventReceiptId);
    assert.equal(recovery.executionAgentId, recovery.persistedAgentId);
    assert.deepEqual(recovery, {
      deliveryReceipts: 1,
      executions: 1,
      persistedDaemonAgents: 1,
      persistedAgentId: recovery.executionAgentId,
      sessionDaemonId: enrollment.daemonId,
      sessionMatchesAssociation: true,
      executionAgentId: recovery.executionAgentId,
      persistedAssociations: 1,
      createAttempts: 2,
      recoveredAgentId: recovery.executionAgentId,
      recoveredCurrentState: true,
    });

    await hub.allowRecoveredCompletion();
    const recovered = await hub.completedRun(run.executionId);

    assert.deepEqual(recovered, {
      prompt: "Deploy requested for phase-five-operator",
      output: "phase-five:requested",
      status: "succeeded",
      daemonId: enrollment.daemonId,
      agentId: recovery.persistedAgentId,
    });
  }, 120_000);

  it.each([false, true])(
    "preserves a credentialed execution across a real Hub restart (crash=%s)",
    async (crash) => {
      await hub.connect();
      await hub.daemonIsConnected();
      await hub.installProductionConfiguration();
      const run = await hub.beginCredentialRun();
      const before = await hub.sessionEvidence(run.executionId);
      const issued = await hub.credentialEvents();
      assert.equal(issued.length, 1);
      assert.equal(issued[0]?.["action"], "mint");
      const after = await hub.restartHubWithRunningAgent(run.executionId, crash);
      assert.deepEqual(after, before);
      assert.deepEqual(await hub.credentialEvents(), issued);
      await hub.allowRecoveredCompletion();
      const completed = await hub.completedRun(run.executionId);
      assert.equal(completed.status, "succeeded");
      assert.equal(completed.agentId, run.agentId);
      await hub.credentialIsRevoked();
      assert.deepEqual(await hub.credentialEvents(), [
        ...issued,
        { action: "revoke", token: issued[0]?.["token"] },
      ]);
    },
    120_000,
  );

  it.each([
    { crash: false, finishWhileDown: false },
    { crash: true, finishWhileDown: false },
    { crash: false, finishWhileDown: true },
    { crash: true, finishWhileDown: true },
  ])(
    "finishes a run whose Hub restarts during a tool call (crash=$crash, finishes while down=$finishWhileDown)",
    async ({ crash, finishWhileDown }) => {
      await hub.connect();
      await hub.daemonIsConnected();
      const run = await hub.beginToolRun();

      await hub.restartHubDuringTool(crash, finishWhileDown);

      const completed = await hub.completedRun(run.executionId);
      assert.equal(completed.status, "succeeded");
      assert.equal(await hub.agentPrompts(), 1);
      await hub.turnIsRecorded(run.executionId);
      const events = await hub.timelineEvents(run.executionId);
      for (const kind of ["tool_started", "tool_finished"]) {
        assert.equal(events.filter((event) => event.kind === kind).length, 1, kind);
      }
    },
    120_000,
  );

  it("fails the same running agent as daemon_restarted after a real daemon restart", async () => {
    const enrollment = await hub.connect();
    await hub.daemonIsConnected();
    await hub.installProductionConfiguration();
    const run = await hub.beginDaemonRestartRun();

    const recovery = await hub.restartDaemonAndRecover(run.executionId);
    assert.deepEqual(recovery, {
      persistedDaemonAgents: 1,
      executionAgentId: run.agentId,
      persistedAgentId: run.agentId,
      sessionDaemonId: enrollment.daemonId,
      associationDaemonId: enrollment.daemonId,
      createAttempts: 1,
      promptAttempts: 1,
      recoveryCreateAttempts: 0,
      statusImmediatelyBeforeRestart: "running",
      recoveredStatusAfterRestart: "closed",
      executionStatus: "failed",
      executionResult: {
        status: "failed",
        reason: "daemon_restarted",
        // What the agent had said before the restart is kept with the failure.
        report: "phase-five:unknown",
      },
    });
  }, 120_000);
  it("keeps one execution and one terminal result through routine loopback reconnect", async () => {
    const enrollment = await hub.connect();
    await hub.daemonIsConnected();
    await hub.installProductionConfiguration();
    const run = await hub.beginCredentialRun();
    const identityBefore = await hub.reconnectIdentity(run.executionId);
    const evidence = await hub.routineReconnect(run.executionId);
    const identityAfter = await hub.reconnectIdentity(run.executionId);
    for (const identity of [identityBefore, identityAfter]) {
      for (const value of Object.values(identity)) assert.ok(value.length > 0);
      assert.equal(identity.enrollmentDaemonId, enrollment.daemonId);
      assert.equal(identity.sessionDaemonId, identity.enrollmentDaemonId);
      assert.equal(identity.sessionAgentId, run.agentId);
    }
    assert.deepEqual(identityAfter, identityBefore);
    assert.equal(evidence.executions, 1);
    assert.equal(evidence.providerExecutions, 1);
    assert.equal(evidence.terminalResults, 1);
    assert.ok(evidence.connectionsAfter > evidence.connectionsBefore);
    assert.equal(evidence.completed.status, "succeeded");
    assert.equal(evidence.completed.agentId, run.agentId);
  }, 120_000);

  it("stops an active source agent once and completes a later job on the same daemon", async () => {
    await hub.connect();
    await hub.daemonIsConnected();
    await hub.installProductionConfiguration("Deploy daemon-restart for phase-five-operator");
    const first = await hub.beginActiveRun("deploy");
    const identity = await hub.sessionEvidence(first.executionId);
    const stopped = await hub.stopExecutionRun(first.executionId);
    assert.deepEqual(stopped.disposition, {
      runId: stopped.runId,
      status: "canceled",
      cleanupState: "confirmed",
    });
    assert.deepEqual(await hub.stopExecutionRun(first.executionId), stopped);
    const canceled = await hub.terminalExecutionEvidence(first.executionId);
    assert.equal(canceled.results.length, 1);
    assert.equal(canceled.results[0]?.status, "failed");
    assert.deepEqual(canceled.results[0]?.result, { status: "canceled" });
    assert.equal(canceled.providerExecutions, 1);
    await hub.installProductionConfiguration("Deploy successor for phase-five-operator");
    const successor = await hub.runManual("stop-successor", "successor");
    await hub.allowRecoveredCompletion();
    const completed = await hub.completedRun(successor.executionId);
    assert.equal(completed.status, "succeeded");
    assert.equal(completed.daemonId, identity.daemonId);
    assert.equal(completed.agentId, successor.agentId);
    assert.deepEqual(await hub.terminalExecutionEvidence(first.executionId), canceled);
    const later = await hub.terminalExecutionEvidence(successor.executionId);
    assert.equal(later.results.length, 1);
    assert.equal(later.providerExecutions, 1);
  }, 120_000);
});
