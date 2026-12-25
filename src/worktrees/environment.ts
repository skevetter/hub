import type { CompiledProjectConfiguration } from "../configuration/store.js";
import { isScriptStep } from "../config/compiler.js";
import type { RunWorktree } from "./runtime.js";

type Environment = CompiledProjectConfiguration["environments"][number];
type DaemonEnvironment = Extract<Environment, { kind: "daemon" }>;

/**
 * The environment whose worktree the whole run shares: one a script step names which asks for a
 * worktree. Without a script step, each agent keeps getting its own.
 */
export function runWorktreeEnvironment(
  configuration: CompiledProjectConfiguration,
  trigger: CompiledProjectConfiguration["triggers"][number],
): DaemonEnvironment | undefined {
  const named = new Set(trigger.steps.filter(isScriptStep).map((step) => step.environment));
  return configuration.environments.find(
    (environment): environment is DaemonEnvironment =>
      environment.kind === "daemon" &&
      environment.worktree !== undefined &&
      named.has(environment.name),
  );
}

/** The configuration with that environment pointed at the run's worktree, on its daemon. */
export function placedInWorktree(
  configuration: CompiledProjectConfiguration,
  name: string,
  worktree: RunWorktree,
): CompiledProjectConfiguration {
  const environments = configuration.environments.map((environment): Environment => {
    if (environment.kind !== "daemon" || environment.name !== name) return environment;
    const { daemons, worktree: _authored, ...rest } = environment;
    const chosen = daemons?.find(({ daemonId }) => daemonId === worktree.daemonId);
    return {
      ...rest,
      daemon: chosen?.name ?? rest.daemon,
      daemonId: worktree.daemonId,
      cwd: worktree.path,
    };
  });
  return { ...configuration, environments };
}
