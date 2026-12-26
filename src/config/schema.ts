import {
  compileHubConfig,
  type AuthoredEnvironment,
  type CompiledTriggerFilter,
  type CompiledTrigger,
} from "./compiler.js";

export { compileHubConfig };

export type JsonPrimitive = string | number | boolean | null;

type DaemonEnvironment = Extract<AuthoredEnvironment, { kind: "daemon" }>;

export type EnvironmentConfig = AuthoredEnvironment;
export type TriggerFilter = CompiledTriggerFilter;

export type CompiledTriggerConfig = CompiledTrigger;

export type WorktreeTarget = NonNullable<DaemonEnvironment["worktree"]>;
