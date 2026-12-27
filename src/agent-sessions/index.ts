import type { StopInterruptCoverage } from "../db/stop-interrupt.js";
import { createHash } from "node:crypto";
import { DaemonAgentMissingError, DaemonFrameNotSentError } from "../daemons/agents/index.js";
import { finishedSessionRotates } from "./credentials.js";
import type { Database, AgentExecutionRecord } from "../db/types.js";
import {
  DEFAULT_STARTUP_TIMEOUT_MS,
  type LaunchMachineIntent,
} from "../dispatcher/launch-machine-intent.js";
import type { DaemonCreateAgentOptions } from "../daemons/protocol.js";
import { HUB_MCP_SERVER } from "../config/mcp-servers.js";
import type { AgentConnection, AgentEvent } from "../daemons/agents/index.js";
import {
  executionToolDefinitions,
  type OutputExecutorRegistry,
} from "../execution-capabilities/outputs.js";
import {
  deriveAgentExecutionCompletionToken,
  hashAgentExecutionCompletionToken,
} from "../agent-executions/completion-token.js";
import type { UsageReading } from "../daemons/usage-meter.js";
import type { AgentSessionRecord } from "./types.js";
export type { AgentSessionRecord, AgentSessionAction } from "./types.js";

interface DispatchInput {
  executionId: string;
  intent: LaunchMachineIntent;
  connection: AgentConnection;
  createOptions: () => Promise<DaemonCreateAgentOptions>;
  onEvent: (event: AgentEvent) => void;
  onUsage?: (reading: UsageReading) => void;
  /** Called just before the prompt is sent to the daemon, the one step that is not repeatable. */
  beforePromptSend?: () => void;
}

interface DispatchScope {
  policy: LaunchMachineIntent["continuation"];
  startupTimeoutMs: number;
  projectId: string;
  continuationKey: string | null;
  findSession: () => Promise<AgentSessionRecord | undefined>;
}

export class AgentSessionError extends Error {
  readonly #lastError: string | undefined;

  constructor(message: string, options?: ErrorOptions & { lastError?: string | undefined }) {
    super(message, options);
    this.#lastError = options?.lastError;
  }

  get lastError(): string | undefined {
    return this.#lastError;
  }
}
/** The session's agent was found closed: after a reconnect, that is how a daemon restart looks. */
export class AgentClosedError extends AgentSessionError {}

/** Owns session selection, delivery, and cleanup under the same existing database lock. */
export class AgentSessions {
  private readonly outputs: OutputExecutorRegistry;
  private readonly now: () => number;

  constructor(
    private readonly database: Database,
    private readonly secret: string,
    private readonly publicBaseUrl: string,
    { outputs, now = Date.now }: { outputs: OutputExecutorRegistry; now?: () => number },
  ) {
    this.outputs = outputs;
    this.now = now;
  }

  async dispatch(input: DispatchInput): Promise<{
    agentId: string;
    unsubscribe: () => void;
    action: "created" | "continued" | "restored";
  }> {
    await this.requireActiveExecution(input.executionId);
    const policy = input.intent.continuation;
    const startupTimeoutMs = input.intent.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const continuationKey = policy?.key ?? null;
    const projectId = input.intent.projectId;
    const lockId = deriveSessionId(projectId, continuationKey ?? `execution:${input.executionId}`);
    const findSession = async () => {
      const execution = await this.database.findAgentExecutionById(input.executionId);
      if (execution?.agentSessionId)
        return this.database.findAgentSession(execution.agentSessionId);
      return continuationKey === null
        ? this.database.findAgentSession(
            deriveSessionId(projectId, `execution:${input.executionId}`),
          )
        : this.database.findAgentSessionByKey(projectId, continuationKey);
    };
    // External credential minting must not hold a database connection open during shutdown.
    const storedSession = await findSession();
    const options =
      !storedSession ||
      lacksAuthoredServers(storedSession, input.intent) ||
      (await this.shouldRotateFinishedSession(storedSession))
        ? await input.createOptions()
        : undefined;
    const scope = { policy, startupTimeoutMs, projectId, continuationKey, findSession };
    const dispatched = await this.database.withAdvisoryLock(`agent-session:${lockId}`, () =>
      this.dispatchLocked(input, scope, options),
    );
    return dispatched ?? this.dispatch(input);
  }

  private async shouldRotateFinishedSession(session: AgentSessionRecord) {
    return finishedSessionRotates(await this.database.listAgentSessionExecutions(session.id));
  }

  private async selectDispatchSession(
    input: DispatchInput,
    { policy, projectId, continuationKey, findSession }: DispatchScope,
    options: DaemonCreateAgentOptions | undefined,
  ) {
    const tools = executionToolDefinitions(
      input.intent.outputSchema,
      this.outputs.materialize(input.intent.allowOutputs, input.intent.outputContext),
      input.intent.tools,
    );
    const settings = { settings: policy?.compatibility, tools, grants: input.intent.tools };
    const compatibility = fingerprint(settings);
    const compatibilityParts = settingFingerprints(settings);
    let session = await findSession();
    if (session && (await this.shouldRotateFinishedSession(session))) {
      // Completion may have raced credential preparation. Retry outside the lock.
      if (!options) return undefined;
      await this.database.saveAgentSession({ ...session, continuationKey: null });
      session = undefined;
    }
    const id = session?.id ?? deriveSessionId(projectId, `execution:${input.executionId}`);
    if (session) {
      if (session.compatibility !== compatibility) {
        throw new AgentSessionError(
          differingSettings(session.compatibilityParts, compatibilityParts),
        );
      }
      return { id, session };
    }
    if (!options) return undefined;
    const token = deriveAgentExecutionCompletionToken(this.secret, `session:${id}`);
    session = {
      id,
      projectId: input.intent.projectId,
      organizationId: input.intent.organizationId,
      continuationKey,
      daemonId: input.intent.environment.daemonId,
      agentId: null,
      workspaceId: null,
      compatibility,
      compatibilityParts,
      tools,
      capabilityTokenHash: hashAgentExecutionCompletionToken(token),
      creationOptions: this.sessionCreationOptions(options, policy, { id, token }),
    };
    await this.database.saveAgentSession(session);
    return { id, session };
  }

  /**
   * What is stored to create the session's agent. A trigger's MCP servers are left out: their
   * headers and variables carry secrets, so they are resolved again at each launch.
   */
  private sessionCreationOptions(
    options: DaemonCreateAgentOptions,
    policy: DispatchScope["policy"],
    { id, token }: { id: string; token: string },
  ): DaemonCreateAgentOptions {
    const hub =
      policy === undefined
        ? options.mcpServers?.[HUB_MCP_SERVER]
        : {
            type: "http" as const,
            url: new URL(`/agent-sessions/${id}/mcp`, this.publicBaseUrl).toString(),
            headers: { Authorization: `Bearer ${token}` },
          };
    const { mcpServers: _launch, ...stored } = options;
    return { ...stored, ...(hub === undefined ? {} : { mcpServers: { [HUB_MCP_SERVER]: hub } }) };
  }

  /** Also asks for fresh options when another dispatch saved a session without its agent. */
  private async selectLaunchableSession(
    input: DispatchInput,
    scope: DispatchScope,
    options: DaemonCreateAgentOptions | undefined,
  ) {
    const selection = await this.selectDispatchSession(input, scope, options);
    if (selection && !options && lacksAuthoredServers(selection.session, input.intent)) {
      return undefined;
    }
    return selection;
  }

  private async dispatchLocked(
    input: DispatchInput,
    scope: DispatchScope,
    options: DaemonCreateAgentOptions | undefined,
  ) {
    const current = await this.requireActiveExecution(input.executionId);
    const selection = await this.selectLaunchableSession(input, scope, options);
    if (selection === undefined) return undefined;
    const { id } = selection;
    let { session } = selection;
    const { startupTimeoutMs } = scope;
    const activeExecutions = (await this.database.listAgentSessionExecutions(id)).filter(
      (execution) => execution.status === "spawning" || execution.status === "running",
    );
    const deadline = activeExecutions.reduce<number>(
      (earliest, execution) =>
        Math.min(earliest, execution.deadlineAt?.getTime() ?? Number.POSITIVE_INFINITY),
      Number.POSITIVE_INFINITY,
    );
    if (Number.isFinite(deadline))
      await this.database.limitAgentExecutionDeadline(input.executionId, new Date(deadline));
    await this.database.attachExecutionToSession(input.executionId, id);
    let action = recordedAction(current);
    if (session.agentId === null) {
      const agent = await input.connection.create(
        id,
        bootstrapOptions(session, authoredServers(options)),
        startupTimeoutMs,
      );
      // Recorded before the agent is saved: a repeat then either finds no agent and creates it
      // again under the same key, or finds both facts, never an agent with no creator action.
      await this.database.attachExecutionToSession(input.executionId, id, "created");
      session = { ...session, agentId: agent.id, workspaceId: agent.workspaceId };
      await this.database.saveAgentSession(session);
      action = "created";
    }
    if (session.agentId === null || session.workspaceId === null)
      throw new Error("Session agent is missing");
    await this.database.attachAgentToExecution(
      input.executionId,
      session.daemonId,
      session.agentId,
    );
    const agent = await input.connection.get(session.agentId);
    const ownsState = {
      created: action === "created",
      originatedSession:
        id === deriveSessionId(session.projectId, `execution:${input.executionId}`),
      started: current.status === "running",
    };
    if (!agent.archivedAt && isInterrupted(agent.status, ownsState)) {
      if (agent.status === "closed") throw new AgentClosedError("agent_interrupted");
      throw new AgentSessionError("agent_interrupted", { lastError: agent.lastError });
    }
    if (agent.archivedAt) {
      await input.connection.restore(session.workspaceId, startupTimeoutMs);
      action = "restored";
    }
    await this.database.attachExecutionToSession(input.executionId, id, action);
    const unsubscribe = await this.deliver(input, session.agentId, startupTimeoutMs);
    return { agentId: session.agentId, unsubscribe, action };
  }

  private async requireActiveExecution(executionId: string) {
    const execution = await this.database.findAgentExecutionById(executionId);
    if (execution === undefined || !isActive(execution))
      throw new AgentSessionError("execution_terminal");
    return execution;
  }

  private async deliver(
    input: {
      executionId: string;
      intent: LaunchMachineIntent;
      connection: AgentConnection;
      onEvent: (event: AgentEvent) => void;
      onUsage?: (reading: UsageReading) => void;
      beforePromptSend?: () => void;
    },
    agentId: string,
    startupTimeoutMs: number,
  ): Promise<() => void> {
    const unsubscribe = await watchAgent(input.connection, agentId, input.onEvent, input.onUsage);
    try {
      const execution = await this.requireActiveExecution(input.executionId);
      if (execution.deadlineAt !== null && execution.deadlineAt.getTime() <= this.now()) {
        throw new AgentSessionError("execution_deadline_exceeded");
      }
      input.beforePromptSend?.();
      await input.connection.send(
        agentId,
        input.executionId,
        input.intent.continuation === undefined
          ? input.intent.prompt
          : `Hub execution: ${input.executionId}\nUse this executionId for Hub tool calls for this request.\n\n${input.intent.prompt}`,
        startupTimeoutMs,
      );
      return unsubscribe;
    } catch (error) {
      unsubscribe();
      throw error;
    }
  }

  async control(
    execution: AgentExecutionRecord,
    connection: AgentConnection,
    action: "interrupt" | "archive",
  ): Promise<readonly string[] | undefined> {
    const id = execution.agentSessionId;
    if (id === null) return [];
    const session = await this.database.findAgentSession(id);
    if (!session?.agentId || !session.workspaceId) return undefined;
    const { agentId, workspaceId } = session;
    return this.database.withAdvisoryLock(sessionLock(session), async () => {
      const executions = await this.database.listAgentSessionExecutions(id);
      if (!executions.some(isActive)) await connection.control(agentId, workspaceId, action);
      return [];
    });
  }

  async interruptStoppedExecution(
    execution: AgentExecutionRecord,
    connection: AgentConnection | undefined,
    token: string,
    approvedPeerIds: readonly string[],
  ): Promise<"target_gone" | StopInterruptCoverage | string[] | undefined> {
    const id = execution.agentSessionId;
    const session = id === null ? undefined : await this.database.findAgentSession(id);
    const lock =
      session === undefined
        ? `stop-agent:${execution.daemonId}:${execution.daemonAgentId ?? execution.id}`
        : sessionLock(session);
    return this.database.withAdvisoryLock(lock, async () => {
      const current = await this.database.findAgentExecutionById(execution.id);
      if (
        current?.hubAction !== "interrupt" ||
        current.hubActionCompletedAt !== null ||
        current.agentSessionId !== id
      )
        return undefined;
      return this.interruptCurrentExecution(execution, current, {
        sessionId: id,
        connection,
        token,
        approvedPeerIds,
      });
    });
  }

  private async interruptCurrentExecution(
    execution: AgentExecutionRecord,
    current: AgentExecutionRecord,
    {
      sessionId: id,
      connection,
      token,
      approvedPeerIds,
    }: {
      sessionId: string | null;
      connection: AgentConnection | undefined;
      token: string;
      approvedPeerIds: readonly string[];
    },
  ) {
    const refreshed = id === null ? undefined : await this.database.findAgentSession(id);
    const agentId = current.daemonAgentId ?? refreshed?.agentId;
    if (agentId == null) return connection === undefined ? undefined : "target_gone";
    const store = this.database.stopInterrupts;
    const covered = await store.coverage(execution.id, agentId);
    if (covered !== undefined) return covered;
    if (connection === undefined) return undefined;

    const arrivals = id === null ? [] : await this.database.listAgentSessionExecutions(id);
    const peerIds = arrivals.filter(isActive).map((arrival) => arrival.id);
    if (peerIds.some((peer) => !approvedPeerIds.includes(peer))) return "delivery_unconfirmed";

    return this.sendStopInterruptFrame({
      executionId: execution.id,
      agentId,
      connection,
      token,
      peerIds,
    });
  }

  private async sendStopInterruptFrame({
    executionId,
    agentId,
    connection,
    token,
    peerIds,
  }: {
    executionId: string;
    agentId: string;
    connection: AgentConnection;
    token: string;
    peerIds: string[];
  }): Promise<"target_gone" | "delivery_unconfirmed" | string[] | undefined> {
    const store = this.database.stopInterrupts;
    let agent;
    try {
      agent = await connection.get(agentId);
    } catch (error) {
      if (error instanceof DaemonAgentMissingError) return "target_gone";
      throw error;
    }
    if (agent.id !== agentId) return "target_gone";
    if (!(await store.start(executionId, token, agentId))) return undefined;
    let written = false;
    try {
      await connection.control(agentId, agent.workspaceId, "interrupt", () => {
        written = true;
      });
    } catch (error) {
      if (error instanceof DaemonFrameNotSentError) {
        await store.resetUnsent(executionId, token);
        return undefined;
      }
      if (written) await store.recordWrite(executionId, token);
      return "delivery_unconfirmed";
    }
    return (await store.acknowledge(executionId, token, peerIds)) ? peerIds : undefined;
  }

  async releaseAuthority(
    execution: AgentExecutionRecord,
    release: (executionId: string) => Promise<void>,
  ): Promise<void> {
    const sessionId = execution.agentSessionId;
    const session =
      sessionId === null ? undefined : await this.database.findAgentSession(sessionId);
    const owners =
      sessionId === null || !session
        ? [execution.id]
        : await this.database.withAdvisoryLock(sessionLock(session), async () => {
            const executions = await this.database.listAgentSessionExecutions(sessionId);
            if (executions.some((item) => item.status === "spawning" || item.status === "running"))
              return [];
            return executions.map((item) => item.id);
          });
    // Revocation can call upstream services; do not keep a database lock while it runs.
    await Promise.all(owners.map(release));
  }

  async canResumeAuthority(
    execution: AgentExecutionRecord,
    available: (executionId: string) => Promise<boolean>,
  ): Promise<boolean> {
    if (execution.agentSessionId === null) return available(execution.id);
    const owners = await this.database.listAgentSessionExecutions(execution.agentSessionId);
    for (const owner of owners) {
      if (await available(owner.id)) return true;
    }
    return false;
  }
}

function bootstrapOptions(
  session: AgentSessionRecord,
  authored: DaemonCreateAgentOptions["mcpServers"],
): DaemonCreateAgentOptions {
  if (session.optionsReducedAt != null) throw new Error("Reduced session is missing its agent");
  const options = session.creationOptions;
  if (authored === undefined) return options;
  return { ...options, mcpServers: { ...authored, ...options.mcpServers } };
}

function lacksAuthoredServers(session: AgentSessionRecord, intent: LaunchMachineIntent): boolean {
  return session.agentId === null && Object.keys(intent.mcpServers ?? {}).length > 0;
}

function authoredServers(
  options: DaemonCreateAgentOptions | undefined,
): DaemonCreateAgentOptions["mcpServers"] {
  const { [HUB_MCP_SERVER]: _hub, ...authored } = options?.mcpServers ?? {};
  return Object.keys(authored).length === 0 ? undefined : authored;
}

function deriveSessionId(projectId: string, key: string): string {
  const hex = createHash("sha256")
    .update(JSON.stringify(["agent-session", projectId, key]))
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
const SETTING_NAMES: Readonly<Record<string, string>> = {
  provider: "provider",
  model: "model",
  mode: "mode",
  options: "provider options",
  thinkingOptionId: "thinking",
  target: "daemon or working directory",
  env: "environment variables",
  github: "GitHub access",
  mcpServers: "MCP servers",
  background: "background",
  tools: "outputs and tools",
  grants: "integration tools",
};

function settingFingerprints(input: {
  settings: unknown;
  tools: unknown;
  grants: unknown;
}): Record<string, string> {
  const { agent, ...rest } = record(input.settings);
  const parts = { ...rest, ...record(agent), tools: input.tools, grants: input.grants };
  return Object.fromEntries(
    Object.entries(parts)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, fingerprint(value)]),
  );
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? { ...value } : {};
}

function differingSettings(
  before: Readonly<Record<string, string>> | undefined,
  now: Readonly<Record<string, string>>,
): string {
  const keys = before === undefined ? [] : Object.keys({ ...before, ...now });
  const names = keys
    .filter((key) => before?.[key] !== now[key])
    .map((key) => SETTING_NAMES[key] ?? key);
  const which = names.length === 0 ? "" : ` (${names.join(", ")})`;
  return `Continuation settings differ from the existing agent${which}; use a different key or choose a new agent`;
}

function fingerprint(value: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_key, item: unknown) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
          : item,
      ),
    )
    .digest("hex");
}

// A closed agent left by an earlier turn is resumed by the daemon on send. Closed state that
// this execution may have caused (it created the agent or its session, or already started)
// stays an interruption, because resuming would hide a death during its own work.
function isInterrupted(
  status: string,
  owns: { created: boolean; originatedSession: boolean; started: boolean },
): boolean {
  if (status === "error") return true;
  return status === "closed" && (owns.created || owns.originatedSession || owns.started);
}

function recordedAction(execution: AgentExecutionRecord): "created" | "continued" | "restored" {
  return execution.agentSessionAction ?? "continued";
}

function isActive(execution: AgentExecutionRecord): boolean {
  return execution.status === "spawning" || execution.status === "running";
}
export function sessionLock(
  session: Pick<AgentSessionRecord, "id" | "projectId" | "continuationKey">,
): string {
  return `agent-session:${session.continuationKey === null ? session.id : deriveSessionId(session.projectId, session.continuationKey)}`;
}

/** Watches an agent's events and, when asked, the usage it reports. */
export async function watchAgent(
  connection: AgentConnection,
  agentId: string,
  onEvent: (event: AgentEvent) => void,
  onUsage: ((reading: UsageReading) => void) | undefined,
): Promise<() => void> {
  // Listening first catches what the daemon held before the prompt, which `watch` reads.
  const usage = onUsage && watchTurnUsage(connection, agentId, onUsage);
  try {
    const unsubscribe = await connection.watch(agentId, onEvent);
    if (usage === undefined) return unsubscribe;
    return () => {
      usage.release();
      unsubscribe();
    };
  } catch (error) {
    usage?.release();
    throw error;
  }
}

/**
 * A turn's cost is reported when the turn ends, which can be after Hub is done with the execution:
 * an agent's finish call completes it mid-turn. Releasing during a turn therefore listens on until
 * that turn ends.
 */
function watchTurnUsage(
  connection: AgentConnection,
  agentId: string,
  onUsage: (reading: UsageReading) => void,
): { release: () => void } | undefined {
  let inTurn = false;
  let released = false;
  const stop = connection.watchUsage?.(agentId, (reading) => {
    // The next turn belongs to someone else.
    if (released && reading.kind === "turn_started") return stop?.();
    onUsage(reading);
    if (reading.kind === "turn_started") inTurn = true;
    if (reading.kind !== "turn_ended") return undefined;
    inTurn = false;
    if (released) stop?.();
    return undefined;
  });
  if (stop === undefined) return undefined;
  return {
    release: () => {
      released = true;
      if (!inTurn) stop();
    },
  };
}
