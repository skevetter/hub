import type { CompiledLimits } from "../config/limits.js";
import type { LimitRejection } from "../triggers/invocation.js";
import type { LimitsStore } from "./store.js";

export const RUN_COST_LIMIT_REASON = "run_cost_limit";
/** "In 24 hours" is the last 24 hours, whenever it is asked. */
export const LIMIT_WINDOW_MS = 24 * 60 * 60_000;
/** How long a run with its own cost limit waits for a finished agent to report what it cost. */
export const COST_REPORT_WAIT_MS = 2 * 60_000;

export interface LimitedAdmission {
  projectId: string;
  revisionId: string;
  limits: CompiledLimits;
  /** A person asked for this run to try the trigger, so a pause does not stop it. */
  test?: boolean;
}

export interface SettledRun {
  projectId: string;
  configurationRevisionId: string;
  status: string;
}

/**
 * Applies a trigger's `limits`: whether a new run may start, whether a run may take another step,
 * and whether the runs that just finished pause the trigger.
 */
export class LimitsGate {
  /** The admissions in progress, by trigger. Hub is one process, so this orders them all. */
  private readonly admitting = new Map<string, Promise<unknown>>();

  constructor(
    private readonly store: LimitsStore,
    private readonly now: () => Date,
  ) {}

  /**
   * Creates the run with the reason it may not start, if any. One trigger's runs are admitted one
   * at a time, so that two events at once cannot both take the last place.
   */
  async admit<Result>(
    admission: LimitedAdmission,
    create: (rejection: LimitRejection | undefined) => Promise<Result>,
  ): Promise<Result> {
    const key = `${admission.projectId}:${admission.limits.scope}`;
    const turn = (this.admitting.get(key) ?? Promise.resolve()).then(async () =>
      create(await this.refusal(admission)),
    );
    const settled = turn.catch(() => undefined);
    this.admitting.set(key, settled);
    try {
      return await turn;
    } finally {
      if (this.admitting.get(key) === settled) this.admitting.delete(key);
    }
  }

  private async refusal({
    projectId,
    revisionId,
    limits,
    test,
  }: LimitedAdmission): Promise<LimitRejection | undefined> {
    const { scope: trigger, runNames, dailyRuns, dailyCostUsd, consecutiveFailures } = limits;
    const { runCostUsd } = limits;
    if (consecutiveFailures !== undefined && test !== true) {
      await this.pauseIfFailing(projectId, revisionId, limits);
      const pause = await this.store.openPause({ projectId, scope: trigger, revisionId });
      if (pause !== undefined) return { code: "trigger_paused", trigger, limit: pause.failures };
    }
    if (dailyRuns === undefined && dailyCostUsd === undefined) return undefined;
    const usage = await this.store.usage(
      { projectId, runNames },
      new Date(this.now().getTime() - LIMIT_WINDOW_MS),
      runCostUsd,
    );
    if (dailyRuns !== undefined && usage.runs >= dailyRuns) {
      return { code: "daily_run_limit", trigger, limit: dailyRuns };
    }
    if (dailyCostUsd !== undefined && usage.costUsd + usage.estimatedUsd >= dailyCostUsd) {
      return { code: "daily_cost_limit", trigger, limit: dailyCostUsd };
    }
    return undefined;
  }

  /**
   * True while an agent's cost is still on its way: it is reported when the turn ends, which is
   * after the step settled. A cost which never comes holds the run for `COST_REPORT_WAIT_MS`.
   */
  async awaitingCost(runId: string, limits: CompiledLimits | undefined): Promise<boolean> {
    if (limits?.runCostUsd === undefined) return false;
    const since = await this.store.unreportedSince(runId);
    if (since === undefined || this.now().getTime() - since.getTime() >= COST_REPORT_WAIT_MS) {
      return false;
    }
    return !(await this.spentRunLimit(runId, limits));
  }

  /** True when the run has spent its own limit, so it takes no further step. */
  async spentRunLimit(runId: string, limits: CompiledLimits | undefined): Promise<boolean> {
    if (limits?.runCostUsd === undefined) return false;
    return (await this.store.runCost(runId)) >= limits.runCostUsd;
  }

  /** Pauses the trigger as soon as its streak is complete, ahead of its next event. */
  async settled(run: SettledRun, limits: CompiledLimits | undefined): Promise<void> {
    if (limits?.consecutiveFailures === undefined) return;
    if (run.status !== "failed" && run.status !== "timed_out") return;
    await this.pauseIfFailing(run.projectId, run.configurationRevisionId, limits);
  }

  private async pauseIfFailing(
    projectId: string,
    revisionId: string,
    { scope, runNames, consecutiveFailures }: CompiledLimits,
  ): Promise<void> {
    if (consecutiveFailures === undefined) return;
    await this.store.pauseIfFailing({
      projectId,
      revisionId,
      scope,
      runNames,
      failures: consecutiveFailures,
    });
  }
}
