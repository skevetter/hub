import type { WorktreeTarget } from "../config/index.js";
import type { CompiledAgent, JsonValue } from "../config/compiler.js";
import type {
  HubExecutionAgentSnapshot,
  HubExecutionAgentStreamEvent,
  HubProviderSnapshot,
} from "../hub/protocol.js";
import type { AgentConnection, AgentHistory } from "./agents/index.js";
import type { TerminalConnection } from "./terminals/index.js";
import type { WorkspaceConnection } from "./workspaces.js";

export interface DaemonCreateAgentOptions {
  provider: string;
  /** Explicit agent title, shown beside the workspace title in Paseo. */
  title?: string;
  /** Title for the workspace the daemon creates for the agent, set once the agent exists. */
  workspaceTitle?: string;
  background?: boolean;
  mode?: string;
  model?: string;
  thinkingOptionId?: string;
  providerOptions?: Readonly<Record<string, JsonValue>>;
  /** Absent for a provider whose daemon contract takes no tool policy (omp, run in mode full). */
  toolPolicy?: ToolPolicy;
  cwd: string;
  env: Record<string, string>;
  /** Hub serves its own tools over HTTP; a trigger may add other servers beside it. */
  mcpServers?: Record<string, McpServerConfig> & { hub?: McpHttpServerConfig };
  worktree?: WorktreeTarget;
}

export interface McpToolRef {
  kind: "mcp";
  server: string;
  tool: string;
}

export interface ToolPolicy {
  preapproved: readonly McpToolRef[];
}

export interface McpHttpServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string>;
}

export type McpServerConfig =
  | McpHttpServerConfig
  | { type: "sse"; url: string; headers?: Record<string, string> }
  | { type: "stdio"; command: string; args?: string[]; env?: Record<string, string> };

export type DaemonTimelineItem = Extract<
  HubExecutionAgentStreamEvent,
  { type: "timeline" }
>["item"];

export type DaemonAgentStreamEvent = HubExecutionAgentStreamEvent;

export interface DaemonAgentStreamDaemonEvent {
  type: "agent_stream";
  executionId: string;
  agentId: string;
  event: DaemonAgentStreamEvent;
  timestamp: string;
}

export interface DaemonAgentUpdateEvent {
  type: "agent_update";
  executionId: string;
  agentId: string;
  agent: HubExecutionAgentSnapshot;
  timestamp: string;
}

export type DaemonEvent = DaemonAgentStreamDaemonEvent | DaemonAgentUpdateEvent;

export interface AgentValidationIssue {
  path: readonly (string | number)[];
  message: string;
}

export type AgentValidationVerdict =
  | { valid: true }
  | { valid: false; issues: readonly AgentValidationIssue[] };

export interface DaemonConnection {
  agents: AgentConnection;
  history?: AgentHistory;
  /** Absent on a connection that cannot run script steps. */
  terminals?: TerminalConnection;
  /** Absent on a connection that cannot give a run a worktree. */
  workspaces?: WorkspaceConnection;
  /** What the daemon's owner lets this Hub do. */
  permissions?: readonly string[];
  getProviderSnapshot(options: { cwd?: string }): Promise<HubProviderSnapshot>;
  refreshProviderSnapshot(options: { cwd?: string; providers?: string[] }): Promise<void>;
  /** The daemon's own answer about whether it can run this agent as configured. */
  validateAgentConfiguration(
    agent: CompiledAgent,
    options?: { cwd?: string },
  ): Promise<AgentValidationVerdict>;
}

export interface DaemonConnections {
  connection(daemonId: string): DaemonConnection | undefined;
  dispatchableDaemonIds(): readonly string[];
  /** Changes whenever the daemon becomes usable; absent means outages cannot be told apart. */
  usableEpoch?(daemonId: string): number;
}

/** A durable daemon request may have succeeded before its acknowledgement was lost. */
export class DaemonResponseLostError extends Error {
  constructor() {
    super("daemon response was lost");
    this.name = "DaemonResponseLostError";
  }
}
