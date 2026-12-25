import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import type { AgentSessionRecord } from "../agent-sessions/types.js";
import { testDatabaseRuntime } from "../db/test-utils/embedded.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { daemonEngine as fixture, FIRST, SECOND } from "./test-utils/daemon-engine.js";

const AGENT_RUN = `
run:
  target: { daemon: [one, two], cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  continuation: { mode: key, key: release }
  prompt: Handle it
  max_runtime: 1h
`;

const SCRIPT_THEN_AGENT = `
target: { daemon: [one, two], cwd: /workspace }
steps:
  - id: build
    script: ./build.sh
  - id: review
    agent: { provider: codex, mode: full-access }
    prompt: Review the build
    max_runtime: 1h
`;

const placements = (intents: readonly LaunchMachineIntent[]) =>
  intents.map(({ environment }) => [environment.authoredSlug, environment.daemonId]);

describe("a trigger that lists several daemons", () => {
  it("runs on the first while it is available", async () => {
    const context = await fixture(AGENT_RUN, new Set([FIRST, SECOND]));
    await context.start();
    await context.engine.processAvailable();
    assert.deepEqual(placements(context.intents), [["one", FIRST]]);
    await context.engine.stop();
  });

  it("runs on the second when the first is away", async () => {
    const context = await fixture(AGENT_RUN, new Set([SECOND]));
    await context.start();
    await context.engine.processAvailable();
    assert.deepEqual(placements(context.intents), [["two", SECOND]]);
    await context.engine.stop();
  });

  it("waits with none available, then starts on whichever connects, within one retry", async () => {
    const connected = new Set<string>();
    const context = await fixture(AGENT_RUN, connected);
    await context.start();
    await context.engine.processAvailable();
    assert.deepEqual(context.intents, []);

    connected.add(SECOND);
    context.advance(31_000);
    await context.engine.processAvailable();

    assert.deepEqual(placements(context.intents), [["two", SECOND]]);
    await context.engine.stop();
  });

  it("keeps a conversation on its daemon, waiting for it although another is up", async () => {
    const connected = new Set([SECOND]);
    const context = await fixture(AGENT_RUN, connected);
    const session: AgentSessionRecord = {
      id: randomUUID(),
      organizationId: "org-1",
      projectId: context.project.id,
      continuationKey: "custom:release",
      daemonId: FIRST,
      agentId: "agent-1",
      workspaceId: "workspace-1",
      compatibility: "earlier",
      capabilityTokenHash: "hash",
      tools: [],
      creationOptions: { provider: "codex", cwd: "/workspace", env: {} },
    };
    await context.database.saveAgentSession(session);
    await context.start();
    await context.engine.processAvailable();
    assert.deepEqual(context.intents, []);

    connected.add(FIRST);
    context.advance(31_000);
    await context.engine.processAvailable();

    assert.deepEqual(placements(context.intents), [["one", FIRST]]);
    await context.engine.stop();
  });

  it("does not wait for the daemon of a conversation whose agent is about to be replaced", async () => {
    const connected = new Set([FIRST, SECOND]);
    const context = await fixture(AGENT_RUN, connected);
    await context.start();
    await context.engine.processAvailable();
    const [earlier] = context.intents;
    assert.ok(earlier?.workflowStepRunId);
    const execution = await context.database.findAgentExecutionByWorkflowStepRunId(
      earlier.workflowStepRunId,
    );
    assert.ok(execution);
    const session: AgentSessionRecord = {
      id: randomUUID(),
      organizationId: "org-1",
      projectId: context.project.id,
      continuationKey: "custom:release",
      daemonId: FIRST,
      agentId: "agent-1",
      workspaceId: "workspace-1",
      compatibility: "earlier",
      capabilityTokenHash: "hash",
      tools: [],
      creationOptions: { provider: "codex", cwd: "/workspace", env: {} },
    };
    await context.database.saveAgentSession(session);
    // The earlier turn finished on a credential that has expired, so dispatch starts a new agent.
    await testDatabaseRuntime(context.database).query(
      `update agent_executions
       set agent_session_id = $2, status = 'succeeded', completed_at = now(),
           used_temporary_credentials = true
       where id = $1`,
      [execution.id, session.id],
    );
    await context.database.completeWorkflowStep(execution.id, "succeeded", {});
    await context.engine.processAvailable();

    connected.delete(FIRST);
    context.advance(1_000);
    await context.start();
    await context.engine.processAvailable();

    assert.deepEqual(placements(context.intents), [
      ["one", FIRST],
      ["two", SECOND],
    ]);
    await context.engine.stop();
  });

  it("keeps a run's later agent on the daemon its script ran on", async () => {
    const connected = new Set([SECOND]);
    const context = await fixture(SCRIPT_THEN_AGENT, connected);
    await context.start();
    await context.engine.processAvailable();
    // The first daemon is back before the next step, which still follows the script.
    connected.add(FIRST);
    for (let attempt = 0; attempt < 400 && context.intents.length === 0; attempt += 1) {
      await context.engine.processAvailable();
      context.advance(1_000);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }

    assert.deepEqual([...new Set(context.scriptDaemons)], [SECOND]);
    assert.deepEqual(placements(context.intents), [["two", SECOND]]);
    await context.engine.stop();
  });
});
