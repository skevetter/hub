import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";

/** The smallest launch of an agent in one directory on one daemon. */
export function agentLaunchIntent(daemonId: string, cwd: string): LaunchMachineIntent {
  return {
    kind: "launch_machine",
    organizationId: "org-1",
    projectId: "project-1",
    triggerRunId: "run-1",
    triggerName: "agent",
    environmentName: "environment",
    environment: { kind: "daemon", authoredSlug: "devbox", daemonId, cwd },
    prompt: "work",
    agent: { provider: "codex" },
    allowOutputs: [],
    autoArchive: true,
    background: false,
    triggerContext: null,
    outputContext: null,
    configurationRevisionId: "revision-1",
  };
}
