import type { IntegrationToolGrants } from "../integration-tools/grants.js";
import type { AllowedOutput } from "../execution-capabilities/outputs.js";
import type { TriggerAgentConfig } from "../triggers/index.js";
import type { WorktreeTarget } from "../config/index.js";
import type { JsonValue } from "../config/compiler.js";
import type { AuthoredMcpServers } from "../config/mcp-servers.js";
import type { CompiledGitHubAuthority } from "../config/github-authority.js";

export const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;

export interface DaemonEnvironmentTarget {
  kind: "daemon";
  daemonId: string;
  authoredSlug: string;
  cwd: string;
  env?: Record<string, string>;
  worktree?: WorktreeTarget;
}

export interface LaunchMachineIntent {
  continuation?: { key: string | null; compatibility: unknown };
  kind: "launch_machine";
  organizationId: string;
  projectId: string;
  triggerRunId: string;
  workflowStepRunId?: string;
  /** The trigger's name as the user wrote it; never the internal name of one of its events. */
  triggerName: string;
  environmentName: string;
  environment: DaemonEnvironmentTarget;
  /**
   * Set when the trigger lists several daemons: the list, and those ahead of the chosen one that
   * could not take work. For the run's page; nothing dispatches from it.
   */
  daemonPlacement?: { listed: readonly string[]; unavailable: readonly string[] };
  env?: Readonly<Record<string, string>>;
  github?: CompiledGitHubAuthority;
  /** As authored: connection references stay unresolved, so no secret is stored with the run. */
  mcpServers?: AuthoredMcpServers;
  tools?: IntegrationToolGrants;
  /** Authored workspace title, already rendered; absent means Hub's default workspace title. */
  title?: string;
  prompt: string;
  agent: TriggerAgentConfig;
  allowOutputs: readonly AllowedOutput[];
  timeoutMs?: number;
  startupTimeoutMs?: number;
  idleTimeoutMs?: number;
  autoArchive: boolean;
  background: boolean;
  /** Complete the execution when the agent's turn ends without finish_execution. */
  completeOnTurnEnd?: boolean;
  /** The last agent step by position: its answer is kept out of step output. */
  replyMessage?: true;
  /** The run's reply may be this step's final answer. Watching it grants no tool. */
  replyCaptureCandidate?: true;
  triggerContext: unknown;
  outputContext: unknown;
  outputSchema?: JsonValue;
  configurationRevisionId: string;
  deadlineAt?: Date;
}

function stepGrants({ github, mcpServers }: Pick<LaunchMachineIntent, "github" | "mcpServers">) {
  return {
    ...(github === undefined ? {} : { github }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
  };
}

export function buildLaunchMachineIntent(input: {
  organizationId: string;
  projectId: string;
  triggerRunId: string;
  configurationRevisionId: string;
  triggerName: string;
  environmentName: string;
  environment: DaemonEnvironmentTarget;
  env?: Readonly<Record<string, string>>;
  github?: CompiledGitHubAuthority;
  mcpServers?: AuthoredMcpServers;
  tools?: IntegrationToolGrants;
  title?: string;
  prompt: string;
  agent: TriggerAgentConfig;
  allowOutputs: readonly AllowedOutput[];
  timeoutMs?: number;
  startupTimeoutMs?: number;
  idleTimeoutMs?: number;
  autoArchive: boolean;
  background: boolean;
  /** Complete the execution when the agent's turn ends without finish_execution. */
  completeOnTurnEnd?: boolean;
  replyMessage?: true;
  replyCaptureCandidate?: true;
  triggerContext: unknown;
  outputContext: unknown;
}): LaunchMachineIntent {
  return {
    kind: "launch_machine",
    organizationId: input.organizationId,
    projectId: input.projectId,
    triggerRunId: input.triggerRunId,
    triggerName: input.triggerName,
    environmentName: input.environmentName,
    environment: input.environment,
    ...(input.env === undefined ? {} : { env: input.env }),
    ...stepGrants(input),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    ...(input.title === undefined ? {} : { title: input.title }),
    prompt: input.prompt,
    agent: input.agent,
    allowOutputs: input.allowOutputs,
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: input.startupTimeoutMs }),
    ...(input.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: input.idleTimeoutMs }),
    autoArchive: input.autoArchive,
    background: input.background,
    ...(input.completeOnTurnEnd === true ? { completeOnTurnEnd: true } : {}),
    ...(input.replyMessage === true ? { replyMessage: true } : {}),
    ...(input.replyCaptureCandidate === true ? { replyCaptureCandidate: true } : {}),
    triggerContext: input.triggerContext,
    outputContext: input.outputContext,
    configurationRevisionId: input.configurationRevisionId,
  };
}
