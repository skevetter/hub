import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { AgentSessions } from "./index.js";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import type { Database } from "../db/types.js";
import { seedProject } from "../db/test-utils/seed-run.js";
import { enrollTestDaemon } from "../test-utils/project-configuration.js";
import { OutputExecutorRegistry, replyOutputTool } from "../execution-capabilities/outputs.js";
import { FinishCallRegistry } from "../execution-capabilities/finish-calls.js";
import { createExecutionCapabilityServer } from "../execution-capabilities/server.js";
import { readMcpMessage } from "../test-utils/mcp-response.js";
import { TestAgents } from "./test-utils.js";
import { mcpServerConfigs, type AuthoredMcpServers } from "../config/mcp-servers.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { RunPayloadRetention } from "../run-payload-retention/index.js";
import {
  build14Selection,
  credentialHistories,
  upgradedSelection,
  type LegacyLaunchIntent,
} from "./credential-test-fixtures.js";

const DAEMON = "6d0f0c0a-1111-4a0b-9d57-2f9d3f6f1c01";

const OTHER_DAEMON = "6d0f0c0a-2222-4a0b-9d57-2f9d3f6f1c02";

async function completeAt(database: Database, executionId: string, at: Date) {
  await testDatabaseRuntime(database).query(
    "update agent_executions set completed_at = $2 where id = $1",
    [executionId, at],
  );
}

async function fixture(now = Date.now, finishCalls?: FinishCallRegistry) {
  const database = await createTestDatabase({
    organizationIds: ["org"],
  });
  const { projectId, configurationRevisionId } = await seedProject(database, "org");
  await enrollTestDaemon(database, "org", DAEMON);
  await enrollTestDaemon(database, "org", OTHER_DAEMON);
  const connection = new TestAgents();
  const outputs = new OutputExecutorRegistry();
  const replies: { executionId: string; context: unknown }[] = [];
  outputs.register({
    type: "test.reply",
    tool: replyOutputTool,
    execute: async (input) => {
      replies.push({ executionId: input.agentExecutionId, context: input.outputContext });
    },
  });
  const sessions = new AgentSessions(database, "secret", "https://hub.test", { outputs, now });
  const capabilities = createExecutionCapabilityServer({
    database,
    outputs,
    completionTokenSecret: "secret",
    ...(finishCalls === undefined ? {} : { finishCalls }),
    completeExecution: async ({ executionId }) =>
      (await database.transitionAgentExecution(executionId, "succeeded")).execution,
  });
  async function arrival(
    key: string | null | false = "conversation",
    {
      target = DAEMON,
      env = {},
      prompt = "hello",
      overrides,
      standalone,
    }: {
      target?: string;
      env?: Record<string, string>;
      prompt?: string;
      overrides?: Partial<LaunchMachineIntent>;
      standalone?: boolean;
    } = {},
  ) {
    const executionId = randomUUID();
    const intent: LaunchMachineIntent = {
      kind: "launch_machine",
      organizationId: "org",
      projectId,
      triggerRunId: randomUUID(),
      triggerName: "answer",
      environmentName: "target",
      environment: { kind: "daemon", daemonId: target, authoredSlug: target, cwd: "/repo" },
      agent: { provider: "codex" },
      prompt,
      env,
      allowOutputs: [{ type: "test.reply", max: 1 }],
      autoArchive: true,
      background: false,
      triggerContext: {},
      outputContext: { arrival: executionId },
      configurationRevisionId,
      ...(key === false ? {} : { continuation: { key, compatibility: { target } } }),
      ...overrides,
    };
    const storedIntent = { ...intent };
    if (standalone) Reflect.deleteProperty(storedIntent, "triggerRunId");
    await database.insertAgentExecution({
      id: executionId,
      organizationId: "org",
      projectId,
      machineId: null,
      triggerContext: {},
      outputContext: intent.outputContext,
      configurationRevisionId: intent.configurationRevisionId,
      launchIntent: storedIntent,
      ...(intent.deadlineAt === undefined ? {} : { deadlineAt: intent.deadlineAt }),
    });
    return {
      executionId,
      dispatch: () =>
        sessions.dispatch({
          executionId,
          intent,
          connection,
          onEvent: () => {},
          createOptions: async () => ({
            provider: "codex",
            cwd: "/repo",
            env: intent.github === undefined ? {} : { GH_TOKEN: "scoped-github-token" },
            toolPolicy: { preapproved: [] },
            ...(intent.mcpServers === undefined
              ? {}
              : {
                  mcpServers: mcpServerConfigs(
                    intent.mcpServers,
                    new Map([["mcp_servers.tracker.headers.Authorization", "resolved-secret"]]),
                  ),
                }),
          }),
        }),
    };
  }
  async function execution(id: string) {
    const item = await database.findAgentExecutionById(id);
    if (!item) throw new Error("missing execution");
    return item;
  }
  async function call(
    executionId: string,
    name: string,
    args: Record<string, unknown>,
    ownerId = executionId,
  ) {
    const owner = await execution(ownerId);
    const session = await database.findAgentSession(owner.agentSessionId!);
    if (!session || session.optionsReducedAt != null) throw new Error("missing bootstrap options");
    const mcp = session.creationOptions.mcpServers!["hub"]!;
    const response = await capabilities.handleSession(
      new Request(mcp.url, {
        method: "POST",
        headers: {
          ...mcp.headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: { ...args, executionId } },
        }),
      }),
      session.id,
    );
    return readMcpMessage(response);
  }
  return { database, connection, sessions, replies, arrival, execution, call };
}

test("settles a canceled execution whose agent creation never finished", async () => {
  const f = await fixture();
  const request = await f.arrival();
  vi.spyOn(f.connection, "create").mockRejectedValueOnce(new Error("creation failed"));
  await expect(request.dispatch()).rejects.toThrow("creation failed");
  const { execution } = await f.database.transitionAgentExecution(request.executionId, "failed", {
    result: { status: "canceled" },
    hubAction: "interrupt",
  });
  expect(execution.agentSessionId).not.toBeNull();
  const control = vi.spyOn(f.connection, "control");
  await expect(
    f.sessions.interruptStoppedExecution(execution, f.connection, "stop", []),
  ).resolves.toBe("target_gone");
  expect(control).not.toHaveBeenCalled();
  expect(f.connection.deliveries).toEqual([]);
});

test("continuations reuse matching integration grants and reject a different scope", async () => {
  const f = await fixture();
  const arrival = (channel: string) =>
    f.arrival("conversation", {
      overrides: {
        tools: {
          slack: { connection: "workspace-slack", actions: ["post"], channels: [channel] },
        },
      },
    });
  const first = await arrival("CALLOWED");
  const followUp = await arrival("CALLOWED");
  const differentChannel = await arrival("COTHER");

  const agent = await first.dispatch();
  expect((await followUp.dispatch()).agentId).toBe(agent.agentId);
  await expect(differentChannel.dispatch()).rejects.toThrow("Continuation settings differ");
  expect(f.connection.deliveries).toHaveLength(2);
});

test("same-key arrivals share an agent; an earlier completion cannot archive newer work", async () => {
  const f = await fixture();
  const first = await f.arrival();
  const second = await f.arrival();
  const [a, b] = await Promise.all([first.dispatch(), second.dispatch()]);
  expect(a.agentId).toBe(b.agentId);
  expect(f.connection.creates).toHaveLength(1);
  expect(f.connection.deliveries).toHaveLength(2);
  await f.database.transitionAgentExecution(first.executionId, "succeeded");
  await f.sessions.control(await f.execution(first.executionId), f.connection, "archive");
  expect(f.connection.archives).toBe(0);
  await f.database.transitionAgentExecution(second.executionId, "succeeded");
  await f.sessions.control(await f.execution(second.executionId), f.connection, "archive");
  expect(f.connection.archives).toBe(1);
  const third = await f.arrival();
  expect(await third.dispatch()).toMatchObject({ agentId: a.agentId, action: "restored" });
  expect(f.connection.restorations).toBe(1);
});

function closeAgent(connection: TestAgents, agentId: string) {
  const agent = connection.agents.get(agentId);
  if (!agent) throw new Error("missing agent");
  connection.agents.set(agentId, { ...agent, status: "closed" });
}

test("a follow-up resumes a continuation agent the daemon closed while idle", async () => {
  const f = await fixture();
  const first = await f.arrival();
  const { agentId } = await first.dispatch();
  await f.database.transitionAgentExecution(first.executionId, "succeeded");
  closeAgent(f.connection, agentId);
  const second = await f.arrival();
  expect(await second.dispatch()).toMatchObject({ agentId, action: "continued" });
  expect(f.connection.creates).toHaveLength(1);
  expect(f.connection.deliveries.map((item) => item.agentId)).toEqual([agentId, agentId]);
});

test("a lost status read on a closed continuation agent is retried and still resumes", async () => {
  const f = await fixture();
  const first = await f.arrival();
  const { agentId } = await first.dispatch();
  await f.database.transitionAgentExecution(first.executionId, "succeeded");
  closeAgent(f.connection, agentId);
  const second = await f.arrival();
  vi.spyOn(f.connection, "get").mockRejectedValueOnce(new Error("response lost"));
  await expect(second.dispatch()).rejects.toThrow("response lost");
  expect(await second.dispatch()).toMatchObject({ agentId });
  expect(f.connection.deliveries).toHaveLength(2);
});

test("an agent created for this execution that is already closed stays interrupted", async () => {
  const f = await fixture();
  const request = await f.arrival();
  vi.spyOn(f.connection, "create").mockImplementationOnce(async () => {
    const agent = { id: randomUUID(), workspaceId: randomUUID(), status: "idle" as const };
    f.connection.agents.set(agent.id, { ...agent, status: "closed" });
    return agent;
  });
  await expect(request.dispatch()).rejects.toThrow("agent_interrupted");
  expect(f.connection.deliveries).toEqual([]);
});

test("a follow-up that already started on an agent that then closed is not sent again", async () => {
  const f = await fixture();
  const first = await f.arrival();
  const { agentId } = await first.dispatch();
  await f.database.transitionAgentExecution(first.executionId, "succeeded");
  const second = await f.arrival();
  await second.dispatch();
  await f.database.transitionAgentExecution(second.executionId, "running");
  closeAgent(f.connection, agentId);
  await expect(second.dispatch()).rejects.toThrow("agent_interrupted");
  expect(f.connection.deliveries).toHaveLength(2);
});

test("a retry of the execution that created the session stays interrupted when the agent closed before any send", async () => {
  const f = await fixture();
  const request = await f.arrival();
  vi.spyOn(f.connection, "send").mockRejectedValueOnce(new Error("send failed"));
  await expect(request.dispatch()).rejects.toThrow("send failed");
  const [agentId] = [...f.connection.agents.keys()];
  closeAgent(f.connection, agentId!);
  await expect(request.dispatch()).rejects.toThrow("agent_interrupted");
  expect(f.connection.deliveries).toEqual([]);
});

test("a later execution that creates the agent for an existing session stays interrupted when it is already closed", async () => {
  const f = await fixture();
  const first = await f.arrival();
  vi.spyOn(f.connection, "create").mockRejectedValueOnce(new Error("creation failed"));
  await expect(first.dispatch()).rejects.toThrow("creation failed");
  await f.database.transitionAgentExecution(first.executionId, "failed");
  vi.spyOn(f.connection, "create").mockImplementationOnce(async () => {
    const agent = { id: randomUUID(), workspaceId: randomUUID(), status: "idle" as const };
    f.connection.agents.set(agent.id, { ...agent, status: "closed" });
    return agent;
  });
  const second = await f.arrival();
  await expect(second.dispatch()).rejects.toThrow("agent_interrupted");
  expect(f.connection.deliveries).toEqual([]);
});

test("a retry stays interrupted when its earlier attempt created the agent for an existing session", async () => {
  const f = await fixture();
  const first = await f.arrival();
  vi.spyOn(f.connection, "create").mockRejectedValueOnce(new Error("creation failed"));
  await expect(first.dispatch()).rejects.toThrow("creation failed");
  await f.database.transitionAgentExecution(first.executionId, "failed");
  const second = await f.arrival();
  vi.spyOn(f.connection, "get").mockRejectedValueOnce(new Error("response lost"));
  await expect(second.dispatch()).rejects.toThrow("response lost");
  const [agentId] = [...f.connection.agents.keys()];
  closeAgent(f.connection, agentId!);
  await expect(second.dispatch()).rejects.toThrow("agent_interrupted");
  expect(f.connection.deliveries).toEqual([]);
});

test("session tools keep each arrival's destination and reject stale or foreign execution IDs", async () => {
  const f = await fixture();
  const first = await f.arrival();
  const second = await f.arrival();
  await first.dispatch();
  await second.dispatch();
  expect(await f.call(first.executionId, "reply", { content: "first" })).toMatchObject({
    result: { content: [{ type: "text", text: "Output sent" }] },
  });
  expect(await f.call(first.executionId, "finish_execution", {})).toMatchObject({
    result: { content: [{ type: "text", text: "Execution finished" }] },
  });
  expect(await f.call(first.executionId, "reply", { content: "stale" })).toMatchObject({
    result: { isError: true },
  });
  expect(await f.call(second.executionId, "reply", { content: "second" })).toMatchObject({
    result: { content: [{ type: "text", text: "Output sent" }] },
  });
  expect(f.replies).toEqual([
    { executionId: first.executionId, context: { arrival: first.executionId } },
    { executionId: second.executionId, context: { arrival: second.executionId } },
  ]);
  const foreign = await f.arrival("another");
  await foreign.dispatch();
  expect(
    await f.call(foreign.executionId, "finish_execution", {}, second.executionId),
  ).toMatchObject({ result: { isError: true } });
});

test("new-agent policy isolates arrivals and incompatible targets fail without replacement", async () => {
  const f = await fixture();
  const a = await f.arrival(null);
  const b = await f.arrival(null);
  expect((await a.dispatch()).agentId).not.toBe((await b.dispatch()).agentId);
  const first = await f.arrival();
  await first.dispatch();
  const changed = await f.arrival("conversation", {
    target: OTHER_DAEMON,
  });
  await expect(changed.dispatch()).rejects.toThrow("Continuation settings differ");
  expect(f.connection.creates).toHaveLength(3);
});

test("ordinary launches use agent sessions and preserve long prompts without enabling continuation", async () => {
  const f = await fixture();
  const prompt = "Investigate this request.\n" + "Full request context. ".repeat(1_000);
  const first = await f.arrival(false, { prompt });
  const second = await f.arrival(false, { prompt });
  const a = await first.dispatch();
  const replay = await first.dispatch();
  const b = await second.dispatch();
  expect(replay.agentId).toBe(a.agentId);
  expect(b.agentId).not.toBe(a.agentId);
  expect(f.connection.creates).toHaveLength(2);
  expect(f.connection.deliveries).toEqual([
    { agentId: a.agentId, text: prompt },
    { agentId: b.agentId, text: prompt },
  ]);
});

test("steering keeps the active agent's scoped credentials instead of requiring a new agent", async () => {
  const f = await fixture();
  const env = { TOKEN: "${{ paseo.connections.support.token }}" };
  const github = {
    connection: "getpaseo-github",
    repositories: ["getpaseo/paseo"],
    permissions: { contents: "write" as const },
    durationMs: 60 * 60 * 1000,
  };
  const first = await f.arrival("conversation", {
    env,
    prompt: "first request",
    overrides: { github },
  });
  const original = await first.dispatch();
  const next = await f.arrival("conversation", { env, prompt: "follow-up", overrides: { github } });
  expect(await next.dispatch()).toMatchObject({ agentId: original.agentId, action: "continued" });
  expect(f.connection.creates).toHaveLength(1);
  expect(f.connection.creates[0]?.env).toEqual({ GH_TOKEN: "scoped-github-token" });
  expect(f.connection.deliveries).toHaveLength(2);
});

test("steering cannot extend the active agent's original max-runtime deadline", async () => {
  const f = await fixture();
  const deadlineAt = new Date("2030-01-01T01:00:00Z");
  const first = await f.arrival("conversation", {
    prompt: "first request",
    overrides: { deadlineAt },
  });
  await first.dispatch();
  const next = await f.arrival("conversation", {
    prompt: "follow-up",
    overrides: { deadlineAt: new Date("2030-01-01T01:30:00Z") },
  });
  await next.dispatch();
  expect((await f.execution(first.executionId)).deadlineAt).toEqual(deadlineAt);
  expect((await f.execution(next.executionId)).deadlineAt).toEqual(deadlineAt);
});

test("a completed credentialed task gets a fresh agent and isolates the previous agent's tools", async () => {
  const f = await fixture();
  const github = {
    connection: "getpaseo-github",
    repositories: ["getpaseo/paseo"],
    permissions: { contents: "write" as const },
    durationMs: 60 * 60 * 1000,
  };
  const first = await f.arrival("conversation", { prompt: "first", overrides: { github } });
  const original = await first.dispatch();
  await f.database.transitionAgentExecution(first.executionId, "succeeded");
  await f.sessions.releaseAuthority(await f.execution(first.executionId), async () => {});
  const next = await f.arrival("conversation", { prompt: "next task", overrides: { github } });
  const fresh = await next.dispatch();
  expect(fresh.agentId).not.toBe(original.agentId);
  expect(f.connection.creates).toHaveLength(2);
  expect(await f.call(next.executionId, "finish_execution", {}, first.executionId)).toMatchObject({
    result: { isError: true },
  });
});

test("an expired credentialed launch still rotates its session in memory", async () => {
  const f = await fixture(() => Date.parse("2026-10-01T00:00:00Z"));
  const env = { TOKEN: "${{ paseo.connections.support.token }}" };
  const first = await f.arrival("conversation", { env, prompt: "old launch", standalone: true });
  const original = await first.dispatch();
  const completed = await f.database.transitionAgentExecution(first.executionId, "succeeded");
  const sessionId = completed.execution.agentSessionId!;
  await completeAt(f.database, first.executionId, new Date("2026-10-01T00:00:00Z"));
  const cutoff = new Date("2026-10-19T00:00:00Z");
  const now = new Date("2026-11-18T00:00:00Z");
  expect(await f.database.expireLaunchIntent(first.executionId, cutoff, now)).toBe(true);
  expect(await f.database.reduceSessionOptions(sessionId, cutoff, now)).toBe(true);
  expect(await f.execution(first.executionId)).toMatchObject({
    launchIntent: null,
    usedTemporaryCredentials: true,
  });
  const next = await f.arrival("conversation", { env });
  expect(await next.dispatch()).toMatchObject({ action: "created" });
  expect((await f.execution(next.executionId)).daemonAgentId).not.toBe(original.agentId);
  expect((await f.database.findAgentSession(sessionId))?.continuationKey).toBeNull();
});

test.each(credentialHistories)(
  "preserves credential selection for $key in memory",
  async (history) => {
    const old = new Date("2026-10-10T00:00:00Z");
    const now = new Date("2026-11-18T00:00:00Z");
    for (const phase of ["migrated", "backfilled", "redacted"] as const) {
      const f = await fixture(() => old.getTime());
      async function addHistory(intent: LegacyLaunchIntent, ordinal: number) {
        const arrival = await f.arrival(history.key);
        // The row as an earlier build left it: its own intent shape, credential fact and order.
        await testDatabaseRuntime(f.database).query(
          `update agent_executions
           set launch_intent = $2, used_temporary_credentials = $3, started_at = $4
           where id = $1`,
          [
            arrival.executionId,
            intent === null ? null : JSON.stringify(intent),
            history.migrated[ordinal] ?? null,
            new Date(old.getTime() + ordinal),
          ],
        );
        return arrival;
      }
      const [initial, ...remaining] = history.intents;
      const first = await addHistory(initial ?? null, 0);
      const original = await first.dispatch();
      const { execution } = await f.database.transitionAgentExecution(
        first.executionId,
        "succeeded",
      );
      const ids = [first.executionId];
      for (const [index, intent] of remaining.entries()) {
        const extra = await addHistory(intent, index + 1);
        await f.database.attachExecutionToSession(extra.executionId, execution.agentSessionId!);
        await f.database.transitionAgentExecution(extra.executionId, "succeeded");
        ids.push(extra.executionId);
      }
      for (const id of ids) await completeAt(f.database, id, old);
      const before = await Promise.all(ids.map((id) => f.execution(id)));
      expect(build14Selection(before.map(({ launchIntent }) => launchIntent))).toBe(
        history.build14,
      );
      expect(before.map(({ usedTemporaryCredentials }) => usedTemporaryCredentials)).toEqual(
        history.migrated,
      );
      if (phase !== "migrated") {
        const sweep = new RunPayloadRetention(f.database, {
          mode: phase === "backfilled" ? "count" : "on",
          retentionDays: 30,
          maxRunsPerPass: 50,
        });
        expect((await sweep.runBatch(now)).complete).toBe(true);
        const after = await Promise.all(ids.map((id) => f.execution(id)));
        expect(after.map(({ usedTemporaryCredentials }) => usedTemporaryCredentials)).toEqual(
          history.backfilled,
        );
        expect(after.map(({ launchIntentExpiredAt }) => launchIntentExpiredAt != null)).toEqual(
          history.backfilled.map((fact) => phase === "redacted" && fact !== null),
        );
      }
      const chronological = await f.database.listAgentSessionExecutions(execution.agentSessionId!);
      expect(chronological.map(({ id }) => id)).toEqual(ids);
      const next = await f.arrival(history.key);
      const expected = upgradedSelection(history);
      const selected = await next.dispatch();
      expect(selected.action).toBe(expected);
      expect(selected.agentId === original.agentId).toBe(expected === "continued");
    }
  },
);

test("a ping cannot send more work after the inherited deadline while timeout cleanup is pending", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const f = await fixture(() => now);
  const first = await f.arrival("conversation", {
    prompt: "first",
    overrides: { deadlineAt: new Date(now + 1000) },
  });
  await first.dispatch();
  now += 1000;
  const next = await f.arrival("conversation", {
    prompt: "too late",
    overrides: { deadlineAt: new Date(now + 1000) },
  });
  await expect(next.dispatch()).rejects.toThrow("execution_deadline_exceeded");
  expect(f.connection.deliveries).toHaveLength(1);
});

test("a session finish call is recorded against the execution named in its arguments", async () => {
  const finishCalls = new FinishCallRegistry();
  const f = await fixture(Date.now, finishCalls);
  const first = await f.arrival();
  const second = await f.arrival();
  await first.dispatch();
  await second.dispatch();
  const owners: boolean[][] = [];
  const transition = f.database.transitionAgentExecution.bind(f.database);
  vi.spyOn(f.database, "transitionAgentExecution").mockImplementation(async (...args) => {
    owners.push([
      finishCalls.ownsOutcome(first.executionId),
      finishCalls.ownsOutcome(second.executionId),
    ]);
    return transition(...args);
  });

  await f.call(first.executionId, "finish_execution", {});

  // Only the execution that named itself was registered, and before its completion ran.
  expect(owners).toEqual([[true, false]]);
  // Its completion ended it, so the entry is freed once the call returns.
  expect(finishCalls.size).toBe(0);

  const rejected = await f.call(second.executionId, "finish_execution", { unexpected: true });
  expect(rejected).toMatchObject({ result: { isError: true } });
  expect(finishCalls.ownsOutcome(second.executionId)).toBe(false);
});

const TRACKER: AuthoredMcpServers = {
  tracker: {
    type: "http",
    url: "https://api.githubcopilot.com/mcp/",
    headers: { Authorization: "${{ paseo.connections.github.token }}" },
  },
};

test("a trigger's MCP servers reach the agent and their secrets are not stored", async () => {
  const f = await fixture();
  for (const key of [false, "conversation"] as const) {
    const request = await f.arrival(key, { overrides: { mcpServers: TRACKER } });
    await request.dispatch();
    expect(f.connection.creates.at(-1)?.mcpServers).toMatchObject({
      tracker: { headers: { Authorization: "resolved-secret" } },
    });
    const { agentSessionId } = await f.execution(request.executionId);
    const session = await f.database.findAgentSession(agentSessionId ?? "");
    expect(session).toBeDefined();
    expect(JSON.stringify(session)).not.toContain("resolved-secret");
  }
});

test("a retry of a failed agent creation resolves the MCP secrets again", async () => {
  const f = await fixture();
  const request = await f.arrival("conversation", { overrides: { mcpServers: TRACKER } });
  vi.spyOn(f.connection, "create").mockRejectedValueOnce(new Error("creation failed"));
  await expect(request.dispatch()).rejects.toThrow("creation failed");
  await request.dispatch();
  expect(f.connection.creates.at(-1)?.mcpServers).toMatchObject({
    tracker: { headers: { Authorization: "resolved-secret" } },
    hub: { type: "http" },
  });
});
