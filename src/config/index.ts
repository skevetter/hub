import type { InstanceAuthPolicy } from "../auth/instance-policy.js";

export { compileHubConfig } from "./schema.js";
export type { TriggerFilter, WorktreeTarget, CompiledTriggerConfig } from "./schema.js";

export interface RuntimeConfig {
  bind: string;
  trustedClientIpHeader?: string;
  /** Shared secret a fronting proxy adds to every request. Unset accepts every request. */
  originSecret?: string;
  authPolicy: InstanceAuthPolicy;
}
