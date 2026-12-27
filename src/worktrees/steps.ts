import type { CompiledStep } from "../config/compiler.js";
import { isAgentStep } from "../config/compiler.js";
import type { CompiledProjectConfiguration } from "../configuration/store.js";
import type { AcceptedTriggerRunRecord, WorkflowWakeupRecord } from "../db/types.js";
import { chooseDaemon } from "../workflows/daemon-choice.js";
import { renderExecutionTemplate } from "../workflows/expression.js";
import { placedInWorktree, runWorktreeEnvironment } from "./environment.js";
import { NO_WORKTREE_PREFIX } from "./reasons.js";
import { RunWorktrees, type RunWorktreesOptions } from "./runtime.js";

type CompiledRunTrigger = CompiledProjectConfiguration["triggers"][number];

export interface RunWorktreeStepsOptions extends Omit<RunWorktreesOptions, "keeps"> {
  /** The configuration a run was accepted under. */
  configuration: (run: AcceptedTriggerRunRecord) => Promise<CompiledProjectConfiguration>;
}

export interface PlacedRun {
  configuration: CompiledProjectConfiguration;
  worktreeWorkspaceId?: string;
}

interface PreparedStep extends PlacedRun {
  run: AcceptedTriggerRunRecord;
  trigger: CompiledRunTrigger;
  step: CompiledStep;
  /** The step run about to start. */
  next: { id: string };
}

/** Points the steps of a run at its own worktree, making it before the first one starts. */
export class RunWorktreeSteps extends RunWorktrees {
  constructor(private readonly steps: RunWorktreeStepsOptions) {
    super({
      ...steps,
      // A step which keeps its agent's workspace keeps the directory with it.
      keeps: async (run) => {
        const configuration = await steps.configuration(run);
        const trigger = triggerOf(configuration, run);
        return trigger?.steps.some((step) => isAgentStep(step) && !step.autoArchive) === true;
      },
    });
  }

  /** The configuration as the run's steps see it, when its worktree is ready. */
  async placed(
    run: AcceptedTriggerRunRecord,
    configuration: CompiledProjectConfiguration,
    trigger: CompiledRunTrigger,
  ): Promise<PlacedRun> {
    const environment = runWorktreeEnvironment(configuration, trigger);
    if (environment === undefined) return { configuration };
    const worktree = await this.find(run.id);
    if (worktree?.readyAt === undefined) return { configuration };
    return {
      configuration: placedInWorktree(configuration, environment.name, worktree),
      worktreeWorkspaceId: worktree.workspaceId,
    };
  }

  /** Makes the worktree a step is about to run in, if the run needs one and has none. */
  async place<Step extends PreparedStep>(
    prepared: Step,
    wakeup: WorkflowWakeupRecord,
  ): Promise<Step | "deferred" | "failed"> {
    const { run, trigger, step, configuration } = prepared;
    if (prepared.worktreeWorkspaceId !== undefined) return prepared;
    const environment = runWorktreeEnvironment(configuration, trigger);
    if (environment === undefined) return prepared;
    const { worktree } = environment;
    if (worktree?.mode !== "branch-off" || worktree.base === undefined) {
      await this.steps.failRun(
        run.id,
        `${NO_WORKTREE_PREFIX}with a script step the worktree needs mode branch-off and a base`,
        step.id,
      );
      return "failed";
    }
    const { daemons } = environment;
    const outcome = await this.prepare(
      {
        run,
        daemonId:
          daemons === undefined
            ? environment.daemonId
            : chooseDaemon(environment, { dispatchable: this.steps.dispatchableDaemonIds?.() })
                .daemonId,
        repository: environment.cwd,
        base: worktree.base,
        branch: renderExecutionTemplate(worktree.newBranch, run.id),
      },
      { id: step.id, runId: prepared.next.id },
      wakeup,
    );
    if (typeof outcome === "string") return outcome;
    return {
      ...prepared,
      configuration: placedInWorktree(configuration, environment.name, outcome),
      worktreeWorkspaceId: outcome.workspaceId,
    };
  }
}

function triggerOf(
  configuration: CompiledProjectConfiguration,
  run: AcceptedTriggerRunRecord,
): CompiledRunTrigger | undefined {
  return configuration.triggers.find(({ name }) => name === run.configuredTriggerName);
}
