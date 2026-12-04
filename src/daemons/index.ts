import type { RunTimeline } from "../run-timeline/index.js";
import type { Database } from "../db/types.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import type { TriggerProvider } from "../triggers/index.js";
import type { ExecutionAuthority } from "../execution-authority/index.js";
import {
  createDaemonDispatchLifecycle,
  AgentExecutionCompletionFailure,
  DaemonDispatchFailure,
  DaemonSpawnAckTimeoutError,
  type DaemonDispatchLifecycle,
  type DaemonDispatchResult,
  type ExecutionDeadlineClock,
} from "./lifecycle.js";
import type { DaemonConnection } from "./protocol.js";
import type { Logger } from "pino";
import type { OutputExecutorRegistry } from "../execution-capabilities/outputs.js";
import type { OnRunReplyAnswer } from "./reply-capture.js";

export type {
  DaemonAgentStreamEvent,
  DaemonConnection,
  DaemonConnections,
  DaemonCreateAgentOptions,
} from "./protocol.js";
export { DaemonDispatchFailure, DaemonSpawnAckTimeoutError };
export { AgentExecutionCompletionFailure };
export { ActiveDaemonRegistry, createDaemonUpgradeHandler, type DaemonClock } from "./registry.js";
export { enrollDaemon, revokeDaemon, updateDaemonPermissions } from "./registration.js";

interface DaemonModuleTestOptions {
  logger?: Logger;
  dispatchTimeoutMs?: number;
  deadlineClock?: ExecutionDeadlineClock;
}

export interface DaemonModuleOptions {
  database: Database;
  executionCapabilities?: OutputExecutorRegistry;
  providers?: readonly TriggerProvider[];
  executionAuthority?: ExecutionAuthority;
  timeline?: RunTimeline;
  onRunReplyAnswer?: OnRunReplyAnswer;
  connectionForDaemon(daemonId: string): DaemonConnection | undefined;
  daemonUsableEpoch?(daemonId: string): number;
  daemonHoldsSocket?(daemonId: string): boolean;
  publicBaseUrl?: string;
  completionTokenSecret?: string;
  disconnectGraceMs?: number | undefined;
  test?: DaemonModuleTestOptions;
}

export interface DaemonModule {
  readonly kind: "daemon-module";
  readonly lifecycle: DaemonDispatchLifecycle;
}

export function createDaemonModule(options: DaemonModuleOptions): DaemonModule {
  return {
    kind: "daemon-module",
    lifecycle: createDaemonDispatchLifecycle({
      database: options.database,
      disconnectGraceMs: options.disconnectGraceMs,
      connectionForDaemon: (daemonId) => options.connectionForDaemon(daemonId),
      daemonUsableEpoch: (daemonId) => options.daemonUsableEpoch?.(daemonId) ?? 0,
      daemonHoldsSocket: (daemonId) => options.daemonHoldsSocket?.(daemonId) ?? false,
      ...(options.timeline === undefined ? {} : { timeline: options.timeline }),
      ...(options.onRunReplyAnswer === undefined
        ? {}
        : { onRunReplyAnswer: options.onRunReplyAnswer }),
      ...(options.executionCapabilities === undefined
        ? {}
        : { executionCapabilities: options.executionCapabilities }),
      providers: options.providers ?? [],
      ...(options.executionAuthority === undefined
        ? {}
        : { executionAuthority: options.executionAuthority }),
      ...(options.publicBaseUrl === undefined ? {} : { publicBaseUrl: options.publicBaseUrl }),
      ...(options.completionTokenSecret === undefined
        ? {}
        : { completionTokenSecret: options.completionTokenSecret }),
      ...(options.test === undefined ? {} : { test: options.test }),
    }),
  };
}

export async function dispatchLaunchMachineIntent(
  module: DaemonModule,
  intent: LaunchMachineIntent,
): Promise<DaemonDispatchResult> {
  return module.lifecycle.dispatchLaunchMachineIntent(intent);
}
