import { DaemonAgentError } from "./agents/index.js";
import type { AgentConnection, AgentEvent, AgentHistory } from "./agents/index.js";
import { AgentClosedError, AgentSessionError, watchAgent } from "../agent-sessions/index.js";
import type { AgentExecutionRecord, Database, DaemonRecord } from "../db/types.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import type { RunTimeline } from "../run-timeline/index.js";
import type { Logger } from "pino";
import type { DaemonConnection } from "./protocol.js";
import type { RunReplyCapture } from "./reply-capture.js";
import type { TurnEndTracker } from "./turn-end.js";
import {
  MISSED_TURN_TIMELINE_LIMIT,
  readMissedTurn,
  toolCallsSincePrompt,
  type MissedTurn,
} from "./missed-turn.js";
import type { UsageReading } from "./usage-meter.js";

const DAEMON_WAIT_WARN_MS = 10 * 60_000;

/** What recovery needs from the lifecycle that owns the live state of each execution. */
export interface ExecutionRecoveryHost {
  database: Database;
  logger: Logger;
  timeline: RunTimeline | undefined;
  replyCapture: RunReplyCapture | undefined;
  /** One dispatch or recovery at a time for an execution, shared with first dispatches. */
  activeDispatches: Map<string, Promise<unknown>>;
  subscriptions: Map<string, () => void>;
  connectionForDaemon(daemonId: string): DaemonConnection | undefined;
  isStopping(): boolean;
  now(): number;
  report(error: unknown, operation: string, context: Record<string, unknown>): void;
  recoverPendingHubActions(daemonId: string): Promise<void>;
  canResumeAuthority(
    execution: AgentExecutionRecord,
    intent: LaunchMachineIntent,
  ): Promise<boolean>;
  /** Attaches to the execution's agent and sends its prompt under the same message id. */
  redispatch(
    daemonId: string,
    execution: AgentExecutionRecord,
    intent: LaunchMachineIntent,
  ): Promise<string>;
  failExecution(executionId: string, error: unknown): Promise<void>;
  observeSessionEvent(executionId: string, daemonId: string, event: AgentEvent): void;
  releaseExecutionResources(executionId: string): void;
  observeUsage(executionId: string, reading: UsageReading): void;
  turnEnd(executionId: string): TurnEndTracker | undefined;
  settleTurnEnd(executionId: string, tracker: TurnEndTracker): void;
}

/** Puts Hub back in touch with the agents that kept working while it, or their daemon, was away. */
export class ExecutionRecovery {
  private readonly warnedOutages = new Map<string, number>();
  private readonly recoveries = new Set<Promise<void>>();

  constructor(private readonly host: ExecutionRecoveryHost) {}

  recoverDaemon(daemon: DaemonRecord): Promise<void> {
    if (this.host.isStopping()) return Promise.resolve();
    const recovery = Promise.all([
      this.host.recoverPendingHubActions(daemon.id),
      this.recoverLiveExecutions(daemon),
    ]).then(() => undefined);
    this.recoveries.add(recovery);
    void recovery.then(
      () => this.recoveries.delete(recovery),
      () => this.recoveries.delete(recovery),
    );
    return recovery;
  }

  /** The recoveries still running, which shutdown waits for. */
  pending(): Promise<void>[] {
    return [...this.recoveries];
  }

  async subscribe(
    executionId: string,
    daemonId: string,
    connection: DaemonConnection,
  ): Promise<void> {
    const execution = await this.host.database.findAgentExecutionById(executionId);
    if (!execution?.daemonAgentId) return;
    this.resumeTimeline(execution);
    const unsubscribe = await watchAgent(
      connection.agents,
      execution.daemonAgentId,
      (event) => this.host.observeSessionEvent(executionId, daemonId, event),
      // Reconnecting is not the start of the execution, so what the agent holds is no baseline.
      (reading) => {
        if (reading.kind !== "before_prompt") this.host.observeUsage(executionId, reading);
      },
    );
    this.host.subscriptions.get(executionId)?.();
    this.host.subscriptions.set(executionId, unsubscribe);
    await this.releaseIfArchiveFinished(executionId, unsubscribe);
  }

  private resumeTimeline(execution: AgentExecutionRecord): void {
    try {
      const intent = execution.launchIntent;
      this.host.timeline?.resume(
        execution.id,
        intent === null
          ? undefined
          : { organizationId: execution.organizationId, triggerRunId: intent.triggerRunId },
      );
    } catch (error) {
      this.host.report(error, "run.timeline.capture", { executionId: execution.id });
    }
  }

  // The archive can finish while watch() is still pending, so there was nothing to release then.
  private async releaseIfArchiveFinished(
    executionId: string,
    unsubscribe: () => void,
  ): Promise<void> {
    const current = await this.host.database.findAgentExecutionById(executionId);
    if (current === undefined || current.hubActionCompletedAt === null) return;
    if (this.host.subscriptions.get(executionId) === unsubscribe) {
      this.host.releaseExecutionResources(executionId);
    }
  }

  private async recoverLiveExecutions(daemon: DaemonRecord): Promise<void> {
    const executions = await this.host.database.findPendingAgentExecutions();
    const owned = executions.filter(
      (execution) =>
        execution.daemonId === daemon.id ||
        (execution.daemonId === null && execution.machineId === daemon.machineId),
    );
    this.warnWaitedExecutions(daemon, owned);
    await Promise.all(owned.map((execution) => this.recoverExecutionOnce(daemon, execution)));
  }

  private warnWaitedExecutions(daemon: DaemonRecord, executions: AgentExecutionRecord[]): void {
    // The registry hands over the record from before this connect, so "offline" here means this
    // connect ended an outage; a replaced socket or a stale timestamp must not warn.
    if (daemon.presence !== "offline" || daemon.disconnectedAt === null) return;
    const outage = daemon.disconnectedAt.getTime();
    if (this.warnedOutages.get(daemon.id) === outage) return;
    this.warnedOutages.set(daemon.id, outage);
    const waitedMs = this.host.now() - outage;
    if (waitedMs <= DAEMON_WAIT_WARN_MS) return;
    for (const execution of executions) {
      this.host.logger.warn(
        { executionId: execution.id, daemonId: daemon.id, waitedMs },
        "run waited more than 10 minutes for its daemon",
      );
    }
  }

  private recoverExecutionOnce(
    daemon: DaemonRecord,
    execution: AgentExecutionRecord,
  ): Promise<void> {
    const active = this.host.activeDispatches.get(execution.id);
    if (active) {
      return active.then(async () => {
        const current = await this.host.database.findAgentExecutionById(execution.id);
        // Agent identity is persisted before delivery; the replacement must also restore observation.
        if (current !== undefined && isLive(current)) {
          return this.recoverExecutionOnce(daemon, current);
        }
        return undefined;
      });
    }
    const recovery = this.recoverExecution(daemon, execution)
      .catch((error: unknown) => {
        if (!this.host.isStopping()) {
          this.host.report(error, "daemon.execution.recover", {
            executionId: execution.id,
            daemonId: daemon.id,
          });
        }
      })
      .finally(() => {
        if (this.host.activeDispatches.get(execution.id) === recovery)
          this.host.activeDispatches.delete(execution.id);
      });
    this.host.activeDispatches.set(execution.id, recovery);
    return recovery;
  }

  private async recoverExecution(
    daemon: DaemonRecord,
    execution: AgentExecutionRecord,
  ): Promise<void> {
    const connection = this.host.connectionForDaemon(daemon.id);
    if (connection === undefined) return;

    const current = await this.host.database.findAgentExecutionById(execution.id);
    if (current === undefined || !isLive(current)) return;
    if (this.host.isStopping()) return;

    const intent = current.launchIntent;
    if (intent === null) throw new Error("execution launch intent cannot be recovered");
    if (!(await this.host.canResumeAuthority(current, intent))) {
      await this.host.failExecution(
        current.id,
        new AgentSessionError("execution_credentials_unavailable"),
      );
      return;
    }
    // Before the agent is watched again, so that nothing it sends from then on is missed.
    this.resumeTimeline(current);
    let agentId: string;
    try {
      agentId = await this.host.redispatch(daemon.id, current, intent);
    } catch (error) {
      if (error instanceof AgentSessionError || error instanceof DaemonAgentError) {
        await this.host.failExecution(current.id, recoveryFailure(error));
        return;
      }
      throw error;
    }
    await this.restoreMissedToolCalls(current.id, agentId, connection);
    await this.catchUpMissedTurn(current.id, intent, agentId, connection);
  }

  /**
   * A tool call can begin or end while nobody is listening, which would leave the run timeline
   * showing it as still running. The daemon's own timeline has both, and the run timeline keeps
   * one start and one finish per call, so what it already stored is left alone.
   */
  private async restoreMissedToolCalls(
    executionId: string,
    agentId: string,
    { history }: DaemonConnection,
  ): Promise<void> {
    const { timeline } = this.host;
    if (timeline === undefined || history === undefined) return;
    try {
      const page = await history.timeline(agentId, {
        direction: "tail",
        limit: MISSED_TURN_TIMELINE_LIMIT,
      });
      const calls = toolCallsSincePrompt(page, executionId).flatMap(({ item, timestamp }) =>
        item.type === "tool_call"
          ? // The capture reads only the item; a history entry names no provider.
            [
              {
                event: { type: "timeline" as const, provider: "", item: { ...item } },
                at: new Date(timestamp),
              },
            ]
          : [],
      );
      timeline.restoreAgentEvents(executionId, calls);
    } catch (error) {
      this.host.report(error, "daemon.execution.missed-tool-calls", { executionId });
    }
  }

  /**
   * A turn can end while nobody is listening: its `turn_completed` is never sent again. Reads the
   * agent once after it is watched again, and settles a finished turn the way a live event would.
   * Every doubt leaves the execution to its idle timeout.
   */
  private async catchUpMissedTurn(
    executionId: string,
    intent: LaunchMachineIntent,
    agentId: string,
    connection: DaemonConnection,
  ): Promise<void> {
    const wantsReply = this.host.replyCapture?.has(executionId) === true;
    if (intent.completeOnTurnEnd !== true && !wantsReply) return;
    const { history } = connection;
    if (history === undefined) return;
    try {
      const missed = await this.readIdleAgentTurn(executionId, agentId, connection.agents, history);
      if (missed !== undefined && !this.host.isStopping())
        this.settleMissedTurn(executionId, missed);
    } catch (error) {
      this.host.report(error, "daemon.execution.missed-turn", { executionId });
    }
  }

  private settleMissedTurn(executionId: string, missed: MissedTurn): void {
    const { closing, completed, sequence } = missed;
    if (closing !== undefined) {
      this.host.replyCapture?.seed(executionId, { ...closing, completed, sequence });
    }
    const tracker = this.host.turnEnd(executionId);
    if (completed && tracker?.assumeFinished(closing?.text) === true) {
      this.host.settleTurnEnd(executionId, tracker);
    }
  }

  private async readIdleAgentTurn(
    executionId: string,
    agentId: string,
    agents: AgentConnection,
    history: AgentHistory,
  ) {
    const agent = await agents.get(agentId);
    if (agent.status !== "idle" || agent.lastError !== undefined) return undefined;
    if ((agent.pendingPermissions?.length ?? 0) > 0) return undefined;
    const page = await history.timeline(agentId, {
      direction: "tail",
      limit: MISSED_TURN_TIMELINE_LIMIT,
    });
    return readMissedTurn(page, executionId);
  }
}

/**
 * A close that Hub saw happen already failed the execution. One it only finds on reconnecting
 * happened out of sight, which a daemon restart does to every agent.
 */
function recoveryFailure(error: Error): Error {
  return error instanceof AgentClosedError ? new AgentSessionError("daemon_restarted") : error;
}

function isLive({ status }: AgentExecutionRecord): boolean {
  return status === "spawning" || status === "running";
}
