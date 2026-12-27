import { parkWorkflowWakeup } from "./wakeup.js";
import { logger } from "../logger.js";
import type { SlowWait } from "../daemons/terminals/slow-wait.js";
import type { RunTimeline } from "../run-timeline/index.js";
import type { CompiledScriptStep, JsonValue } from "../config/compiler.js";
import { retryWithBackoff, type BackoffPolicy, type RetryRuntime } from "../db/retry.js";
import type {
  AcceptedTriggerRunRecord,
  Database,
  WorkflowStepRunRecord,
  WorkflowWakeupRecord,
} from "../db/types.js";
import { durableExecutionId } from "../daemons/lifecycle.js";
import { DirectoryUse } from "../daemons/directory-use.js";
import type { ExecutionAuthority } from "../execution-authority/index.js";
import {
  ScriptRunAborted,
  TERMINAL_ENDED_MESSAGE,
  type ScriptRunResult,
  type ScriptCleanupTarget,
  type ScriptRunInput,
  type ScriptStepRunner,
} from "../daemons/terminals/script.js";
import { asTriggerContextValue, type TriggerProvider } from "../triggers/index.js";
import { SCRIPT_NO_TOKEN_PREFIX } from "./script-step-reasons.js";
import {
  isScriptStepRun,
  readScriptStepHandle,
  readScriptStepResult,
  scriptTerminalName,
  stepRunIdFromTerminalName,
  type ScriptStepCleanup,
  type ScriptStepResult,
} from "./script-output.js";
import type { ScriptLimits } from "./script-limits.js";

/** A terminal argument over this size would be refused by the host's exec limits. */
export const MAX_EVENT_JSON_BYTES = 100_000;
/** Time past the runner's own deadline for it to kill the terminal before deadline recovery acts. */
const KILL_GRACE_MS = 60_000;
/** A step held back by a concurrency cap is looked at again after this long. */
const CAP_RETRY_MS = 2_000;
const ACTIVE_WATCHER_RETRY_MS = 1_000;
const ARCHIVE_RETRY_MS = 1_000;
/** The sweep runs at most this often on its own. */
const SWEEP_INTERVAL_MS = 60_000;
/** Recording a finished script is worth waiting out a database outage for: about a minute. */
const FINISH_BACKOFF: BackoffPolicy = { baseMs: 500, factor: 2, capMs: 15_000, maxAttempts: 8 };

export const SCRIPT_INTERRUPTED_REASON = "script interrupted: Hub restarted while it was running";
export const SCRIPT_RUNNER_UNAVAILABLE_REASON =
  "This Hub cannot run scripts: it has no daemon terminal channel.";

const EMPTY_RESULT: ScriptStepResult = { exit_code: null, output_tail: "", truncated: false };

export type ScriptStepCredentials = Pick<
  ExecutionAuthority,
  "mintStepToken" | "onExecutionTerminal"
>;

export interface ScriptStepRuntimeOptions {
  database: Database;
  runner: ScriptStepRunner | undefined;
  providers: readonly TriggerProvider[];
  limits: ScriptLimits;
  now: () => Date;
  dispatchableDaemonIds: (() => readonly string[]) | undefined;
  report: (error: unknown, operation: string, diagnostic?: Record<string, unknown>) => void;
  /** Fails the whole run with the reason and tells the run's source. */
  failRun: (triggerRunId: string, reason: string, stepId: string) => Promise<void>;
  /** Tells the run's source the first step has started. */
  notifyStarted: (triggerRunId: string) => Promise<void>;
  /** Makes the retries of the watcher's database writes deterministic in tests. */
  retry?: RetryRuntime | undefined;
  timeline?: RunTimeline;
  /** Shared with the daemon lifecycle, which sends the archives. */
  directories?: DirectoryUse | undefined;
  /** Mints and revokes the tokens of steps with `github`. */
  credentials?: ScriptStepCredentials | undefined;
}

export interface ScriptStepLaunch {
  run: AcceptedTriggerRunRecord;
  step: CompiledScriptStep;
  stepRun: WorkflowStepRunRecord;
  daemonId: string;
  /** Every daemon the step could wait for, in order of preference. */
  wanted?: readonly string[];
  /** The daemon was picked from a list, so the finished step records which. */
  chosenFromSeveral?: true;
  cwd: string;
  /** The run's own worktree workspace, when it has one. */
  workspaceId?: string;
  /** Another step of this run has already started, so the source has been told. */
  runAlreadyStarted: boolean;
}

interface ActiveScript {
  controller: AbortController;
  done: Promise<void>;
  daemonId: string;
  stepRunId: string;
  triggerKey: string;
}

type ScriptWakeupDatabase = Omit<Database, "releaseWorkflowWakeup"> & {
  // The release forwards the stored lease even when it is null.
  releaseWorkflowWakeup(
    triggerRunId: string,
    now: Date,
    claimedLease: WorkflowWakeupRecord["leaseExpiresAt"],
    retryAt?: Date,
  ): Promise<void>;
};

/**
 * Runs script steps for the durable workflow engine. A script outlives the wakeup that starts it,
 * so each one is watched by a task of its own while the engine goes on with other runs. The step
 * is marked running before the terminal exists and is never started again: a restart finds it
 * running, stops whatever it left on the host, and fails it as interrupted.
 *
 * What is guaranteed: a terminal the daemon confirms stopped is recorded as clean, and one it does
 * not confirm is recorded on the step as a pending cleanup that the sweep retries whenever the
 * daemon connects, at start, and about once a minute. What is best effort: the sweep only looks
 * in directories named by a pending record, so a terminal Hub never heard of is not found.
 */
export class ScriptStepRuntime {
  private readonly active = new Map<string, ActiveScript>();
  private sweeping: Promise<void> | undefined;
  private lastSweepAt = 0;
  private readonly directories: DirectoryUse;

  constructor(private readonly options: ScriptStepRuntimeOptions) {
    this.directories = options.directories ?? new DirectoryUse(() => options.now().getTime());
  }

  isActive(triggerRunId: string): boolean {
    return this.active.has(triggerRunId);
  }

  /**
   * A claimed wakeup for a run this process watches may carry a completion wake, so it is given
   * back for a short pause instead of deleted. The next claim after the watcher ends sees it.
   */
  async releaseForActiveWatcher(wakeup: WorkflowWakeupRecord): Promise<void> {
    if (wakeup.leaseExpiresAt === null) return;
    const now = this.options.now();
    await this.options.database.releaseWorkflowWakeup(
      wakeup.triggerRunId,
      now,
      wakeup.leaseExpiresAt,
      new Date(now.getTime() + ACTIVE_WATCHER_RETRY_MS),
    );
  }

  /** Runs a live watcher handles, which need no wakeup of their own. */
  activeRunIds(): string[] {
    return [...this.active.keys()];
  }

  /** Aborts every watcher, which stops its terminal, and waits for them. */
  async stop(): Promise<void> {
    for (const { controller } of this.active.values()) controller.abort();
    await Promise.all([...this.active.values()].map(({ done }) => done));
    await this.sweeping;
  }

  async stopRun(triggerRunId: string): Promise<void> {
    const active = this.active.get(triggerRunId);
    if (active !== undefined) {
      active.controller.abort();
      await active.done;
    }
    await this.cleanupEndedRun(triggerRunId);
  }

  /** Starts the script and returns once it is running. `deferred` means try again later. */
  async start(
    launch: ScriptStepLaunch,
    wakeup: WorkflowWakeupRecord,
  ): Promise<"deferred" | undefined> {
    const { run, step } = launch;
    if (this.options.runner === undefined) {
      await this.options.failRun(run.id, SCRIPT_RUNNER_UNAVAILABLE_REASON, step.id);
      return undefined;
    }
    if (await this.deferStart(launch, wakeup)) return "deferred";
    if (this.atCapacity(launch)) return this.holdStep(run.id, wakeup, CAP_RETRY_MS);
    // Taken before looking for archives, so one that becomes pending meanwhile waits for us.
    const release = this.directories.takeForScript(launch.daemonId, launch.cwd);
    try {
      if (await this.archivePending(launch)) {
        return await this.holdStep(run.id, wakeup, ARCHIVE_RETRY_MS);
      }
      await this.startWatched(launch, wakeup, release);
      return undefined;
    } finally {
      // Once a watcher runs, the directory is its to give back.
      if (!this.active.has(run.id)) release();
    }
  }

  /** Marks the step running and hands it to a watcher, which then owns `release`. */
  private async startWatched(
    launch: ScriptStepLaunch,
    wakeup: WorkflowWakeupRecord,
    release: () => void,
  ): Promise<void> {
    const database: ScriptWakeupDatabase = this.options.database;
    const { run, step, stepRun } = launch;
    const eventJson = await this.eventJson(launch);
    if (eventJson === undefined) return;
    const startedAt = this.options.now();
    const timeoutMs = Math.min(step.maxRuntimeMs, run.deadlineAt.getTime() - startedAt.getTime());
    const started = await database.startWorkflowScriptStep({
      stepRunId: stepRun.id,
      startedAt,
      deadlineAt: new Date(
        Math.min(run.deadlineAt.getTime(), startedAt.getTime() + timeoutMs + KILL_GRACE_MS),
      ),
      // Named from the start, so a step that ends before it has a terminal can still be cleaned up.
      output: { daemon_id: launch.daemonId, cwd: launch.cwd, ...workspaceRecord(launch) },
    });
    if (started?.started !== true) {
      await database.deleteWorkflowWakeup(run.id, wakeup.leaseExpiresAt);
      return;
    }
    this.recordTimelineStart(run, started);
    if (!launch.runAlreadyStarted) await this.options.notifyStarted(run.id);
    this.trackScript(launch, eventJson, timeoutMs, release);
    await database.deleteWorkflowWakeup(run.id, wakeup.leaseExpiresAt);
  }

  /** The step stays pending. Its wakeup comes back after a pause, not at the next tick. */
  private async holdStep(
    triggerRunId: string,
    wakeup: WorkflowWakeupRecord,
    pauseMs: number,
  ): Promise<"deferred"> {
    const database: ScriptWakeupDatabase = this.options.database;
    const now = this.options.now();
    await database.releaseWorkflowWakeup(
      triggerRunId,
      now,
      wakeup.leaseExpiresAt,
      new Date(now.getTime() + pauseMs),
    );
    return "deferred";
  }

  /**
   * The daemon puts a terminal in a workspace open on its directory, and an agent's workspace is
   * one until it is archived, which also ends the terminals in it. Any run's agent counts.
   */
  private async archivePending({ daemonId, cwd }: ScriptStepLaunch): Promise<boolean> {
    const pending = await this.options.database.findPendingHubActions(undefined, {
      kind: "ordinary",
    });
    return this.directories.archiveBlocksScript(pending, daemonId, cwd);
  }

  private recordTimelineStart(
    run: AcceptedTriggerRunRecord,
    started: { stepRun: WorkflowStepRunRecord },
  ): void {
    try {
      this.options.timeline?.recordStepStart(
        {
          organizationId: run.organizationId,
          triggerRunId: run.id,
        },
        started.stepRun.stepId,
      );
    } catch (error) {
      this.options.report(error, "run.timeline.capture", { triggerRunId: run.id });
    }
  }

  private trackScript(
    launch: ScriptStepLaunch,
    eventJson: string,
    timeoutMs: number,
    release: () => void,
  ): void {
    const { run } = launch;
    const controller = new AbortController();
    const done = this.watch(launch, eventJson, Math.max(timeoutMs, 0), controller.signal)
      .catch((error: unknown) =>
        this.options.report(error, "workflow.script.watch", { triggerRunId: run.id }),
      )
      .finally(() => {
        this.active.delete(run.id);
        release();
      });
    this.active.set(run.id, {
      controller,
      done,
      daemonId: launch.daemonId,
      stepRunId: launch.stepRun.id,
      triggerKey: triggerKey(run),
    });
  }

  private atCapacity(launch: ScriptStepLaunch): boolean {
    const { maxPerDaemon, maxPerTrigger } = this.options.limits;
    const key = triggerKey(launch.run);
    let onDaemon = 0;
    let onTrigger = 0;
    for (const running of this.active.values()) {
      if (running.daemonId === launch.daemonId) onDaemon += 1;
      if (running.triggerKey === key) onTrigger += 1;
    }
    return onDaemon >= maxPerDaemon || onTrigger >= maxPerTrigger;
  }

  /**
   * A step left running by a Hub that is gone. Its terminal is stopped and the step fails; the
   * script is not run again, because it may not be safe to repeat.
   */
  async recoverOrphan(
    launch: ScriptStepLaunch,
    wakeup: WorkflowWakeupRecord,
  ): Promise<"deferred" | undefined> {
    const { run, step, stepRun } = launch;
    if (this.isActive(run.id)) {
      await this.releaseForActiveWatcher(wakeup);
      return "deferred";
    }
    if (await this.deferUnavailableDispatch(launch.daemonId, wakeup)) return "deferred";
    let reason = SCRIPT_INTERRUPTED_REASON;
    const handle = readScriptStepHandle(stepRun.output);
    const target: ScriptCleanupTarget = {
      cwd: launch.cwd,
      name: scriptTerminalName(stepRun.id),
      terminalId: handle?.terminal_id,
      workspaceId: handle?.workspace_id ?? launch.workspaceId,
    };
    let output: ScriptStepResult = EMPTY_RESULT;
    try {
      if (this.options.runner === undefined) throw new Error("no terminal channel");
      await this.options.runner.cleanup(launch.daemonId, target);
    } catch (error) {
      this.options.report(error, "workflow.script.recover", {
        triggerRunId: run.id,
        stepId: step.id,
      });
      reason = `${reason}; Hub could not confirm its terminal on the host stopped`;
      output = { ...EMPTY_RESULT, cleanup: cleanupRecord(launch.daemonId, target) };
    }
    await this.revokeToken(stepRun.id);
    await this.finish(stepRun.id, "failed", reason, output);
    return undefined;
  }

  /**
   * Deadline recovery ended these runs' steps in the database without touching the host. Stop
   * the terminals of their script steps, unless a live watcher is doing it already.
   */
  async cleanupEndedRun(triggerRunId: string): Promise<void> {
    if (this.isActive(triggerRunId)) return;
    const steps = await this.options.database.listWorkflowStepRunsForTriggerRun(triggerRunId);
    for (const step of steps) {
      if (isScriptStepRun(step)) await this.revokeToken(step.id);
      await this.settleEndedStep(step);
    }
  }

  /**
   * Stops what pending records name, then every leftover script terminal in their directories
   * that no running step owns. Called when a daemon connects, at start, and about once a minute.
   */
  sweep(daemonId?: string): Promise<void> {
    // One at a time: a sweep that starts while another runs waits, so a daemon that connected
    // meanwhile is still covered.
    const run: Promise<void> = (this.sweeping ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.sweepNow(daemonId))
      .finally(() => {
        this.lastSweepAt = this.options.now().getTime();
        if (this.sweeping === run) this.sweeping = undefined;
      });
    this.sweeping = run;
    return run;
  }

  /** Starts a sweep in the background when none has run for a while. */
  sweepIfDue(): void {
    if (this.sweeping !== undefined || this.options.runner === undefined) return;
    if (this.options.now().getTime() - this.lastSweepAt < SWEEP_INTERVAL_MS) return;
    this.lastSweepAt = this.options.now().getTime();
    void this.sweep().catch((error: unknown) =>
      this.options.report(error, "workflow.script.sweep"),
    );
  }

  /** A script which has not started, so the run can say it is the daemon it waits for. */
  private async deferStart(launch: ScriptStepLaunch, wakeup: WorkflowWakeupRecord) {
    if (!(await this.deferUnavailableDispatch(launch.daemonId, wakeup))) return false;
    const { database } = this.options;
    await database.capacity.markOffline(launch.stepRun.id, launch.wanted ?? [launch.daemonId]);
    return true;
  }

  private async deferUnavailableDispatch(daemonId: string, wakeup: WorkflowWakeupRecord) {
    if (this.options.dispatchableDaemonIds?.().includes(daemonId) !== false) return false;
    await parkWorkflowWakeup(this.options.database, wakeup, daemonId, this.options.now());
    return true;
  }

  private async sweepNow(daemonId: string | undefined): Promise<void> {
    const { database, runner } = this.options;
    if (runner === undefined) return;
    const dispatchable = this.options.dispatchableDaemonIds?.();
    const pending = (await database.listWorkflowScriptStepsPendingCleanup()).filter((step) => {
      const target = pendingDaemon(step);
      return (
        target !== undefined &&
        (daemonId === undefined || target === daemonId) &&
        dispatchable?.includes(target) !== false &&
        // The watched step stops its own terminal. An earlier attempt of the run is not watched.
        this.active.get(step.triggerRunId)?.stepRunId !== step.id
      );
    });
    // Each place to look once: the workspace the daemon chose when a record has it, else the directory.
    const places = new Map<string, { daemon: string; cwd: string; workspaceId?: string }>();
    for (const step of pending) {
      await this.settleEndedStep(step);
      const target = pendingTarget(step);
      if (target === undefined) continue;
      const workspaceId = target.workspaceId;
      places.set(`${target.daemonId}\0${workspaceId ?? target.cwd}`, {
        daemon: target.daemonId,
        cwd: target.cwd,
        ...(workspaceId === undefined ? {} : { workspaceId }),
      });
    }
    for (const { daemon, ...scope } of places.values()) {
      try {
        await runner.sweep(daemon, scope, (name) => this.ownedByRunningStep(name));
      } catch (error) {
        this.options.report(error, "workflow.script.sweep", { daemonId: daemon });
      }
    }
  }

  /** A terminal a running step owns is not a leftover, whatever process holds its watcher. */
  private async ownedByRunningStep(name: string): Promise<boolean> {
    const stepRunId = stepRunIdFromTerminalName(name);
    if (stepRunId === undefined) return false;
    const step = await this.options.database.findWorkflowStepRunById(stepRunId);
    return step?.status === "running" || step?.status === "pending";
  }

  /**
   * An ended step whose output still names a terminal: stop it, and when the daemon confirms,
   * leave the plain result. When it does not, keep a pending record for the sweep.
   */
  private async settleEndedStep(step: WorkflowStepRunRecord): Promise<void> {
    if (
      step.status === "running" ||
      step.status === "pending" ||
      !isScriptStepRun(step) ||
      this.options.runner === undefined
    ) {
      return;
    }
    const target = pendingTarget(step);
    if (target === undefined) return;
    const { daemonId, ...cleanup } = target;
    try {
      await this.options.runner.cleanup(daemonId, cleanup);
    } catch (error) {
      this.options.report(error, "workflow.script.cleanup", {
        triggerRunId: step.triggerRunId,
        stepId: step.stepId,
      });
      const kept = readScriptStepResult(step.output) ?? EMPTY_RESULT;
      await this.options.database.setWorkflowScriptStepOutput(step.id, {
        ...kept,
        cleanup: cleanupRecord(daemonId, cleanup),
      });
      return;
    }
    const { cleanup: _confirmed, ...result } = readScriptStepResult(step.output) ?? EMPTY_RESULT;
    await this.options.database.setWorkflowScriptStepOutput(step.id, result);
  }

  private async watch(
    launch: ScriptStepLaunch,
    eventJson: string,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    const { stepRun } = launch;
    const current = await this.persist(() =>
      this.options.database.findWorkflowStepRunById(stepRun.id),
    );
    if (current?.status !== "running" || signal.aborted) return;
    try {
      const token = await this.stepToken(launch);
      if (token === false || signal.aborted) return;
      await this.runWatched(launch, { eventJson, timeoutMs, signal, token });
    } finally {
      if (launch.step.github !== undefined) await this.revokeToken(stepRun.id);
    }
  }

  /** `false` when the step needed a token and could not get one, so nothing must run. */
  private async stepToken(launch: ScriptStepLaunch): Promise<string | undefined | false> {
    const { run, step, stepRun } = launch;
    if (step.github === undefined) return undefined;
    try {
      const { credentials } = this.options;
      if (credentials === undefined) throw new Error("this Hub cannot mint GitHub tokens");
      return await credentials.mintStepToken({
        stepRunId: stepRun.id,
        projectId: run.projectId,
        triggerContext: run.triggerContext,
        github: step.github,
      });
    } catch (error) {
      this.options.report(error, "workflow.script.token", {
        triggerRunId: run.id,
        stepId: step.id,
      });
      await this.finish(
        stepRun.id,
        "failed",
        `${SCRIPT_NO_TOKEN_PREFIX}${error instanceof Error ? error.message : String(error)}`,
        EMPTY_RESULT,
      );
      return false;
    }
  }

  /** A revocation that fails is retried by the lease, so it never fails the step. */
  private async revokeToken(stepRunId: string): Promise<void> {
    try {
      await this.options.credentials?.onExecutionTerminal(stepRunId);
    } catch (error) {
      this.options.report(error, "workflow.script.token.revoke", { stepRunId });
    }
  }

  private async runWatched(
    launch: ScriptStepLaunch,
    {
      eventJson,
      timeoutMs,
      signal,
      token,
    }: { eventJson: string; timeoutMs: number; signal: AbortSignal; token: string | undefined },
  ): Promise<void> {
    const { run, step, stepRun, daemonId } = launch;
    let result;
    try {
      const runner = this.options.runner;
      if (runner === undefined)
        throw new TypeError("Cannot read properties of undefined (reading 'run')");
      result = await runner.run(daemonId, {
        cwd: launch.cwd,
        workspaceId: launch.workspaceId,
        script: step.script,
        eventJson,
        token,
        name: scriptTerminalName(stepRun.id),
        timeoutMs,
        signal,
        onTerminal: this.terminalRecorder(launch, daemonId, stepRun),
        onSlowWait: slowWaitReporter(launch),
      });
    } catch (error) {
      if (error instanceof ScriptRunAborted) {
        return this.recordAbortedScriptCleanup(stepRun, daemonId, error);
      }
      this.options.report(error, "workflow.script.run", {
        triggerRunId: run.id,
        stepId: step.id,
      });
      await this.finish(
        stepRun.id,
        "failed",
        `script failed: ${error instanceof Error ? error.message : String(error)}`,
        EMPTY_RESULT,
      ).catch((finishError: unknown) =>
        this.options.report(finishError, "workflow.script.finish", { triggerRunId: run.id }),
      );
      return;
    }
    this.reportLostTerminal(launch, result.lostTerminal);
    const reason =
      result.status === "timed_out"
        ? timeoutReason(step.maxRuntimeMs, timeoutMs)
        : result.failureReason;
    await this.finish(stepRun.id, result.status, reason, {
      exit_code: result.exitCode,
      output_tail: result.outputTail,
      truncated: result.truncated,
      ...chosenDaemonRecord(launch),
      ...(result.cleanup === undefined ? {} : { cleanup: cleanupRecord(daemonId, result.cleanup) }),
    }).catch((finishError: unknown) =>
      this.options.report(finishError, "workflow.script.finish", { triggerRunId: run.id }),
    );
  }

  /** The daemon does not say how a terminal ended, so log what Hub saw of it. */
  private reportLostTerminal(
    { run, step }: ScriptStepLaunch,
    history: ScriptRunResult["lostTerminal"],
  ): void {
    if (history === undefined) return;
    this.options.report(new Error(TERMINAL_ENDED_MESSAGE), "workflow.script.terminal-ended", {
      triggerRunId: run.id,
      stepId: step.id,
      ...history,
    });
  }

  private terminalRecorder(
    launch: ScriptStepLaunch,
    daemonId: string,
    stepRun: WorkflowStepRunRecord,
  ): NonNullable<ScriptRunInput["onTerminal"]> {
    const onTerminal: NonNullable<ScriptRunInput["onTerminal"]> = async ({ id, workspaceId }) => {
      await this.persist(() =>
        this.options.database.updateWorkflowScriptStep(stepRun.id, {
          status: "running",
          output: {
            daemon_id: daemonId,
            cwd: launch.cwd,
            terminal_id: id,
            ...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
          },
          at: this.options.now(),
        }),
      );
    };
    return onTerminal;
  }

  private async recordAbortedScriptCleanup(
    stepRun: WorkflowStepRunRecord,
    daemonId: string,
    error: ScriptRunAborted,
  ): Promise<void> {
    const ended = await this.options.database.findWorkflowStepRunById(stepRun.id);
    if (ended?.status === "canceled" && error.cleanup !== undefined) {
      const cleanup = error.cleanup;
      await this.persist(() =>
        this.options.database.setWorkflowScriptStepOutput(stepRun.id, {
          ...EMPTY_RESULT,
          ...(cleanup === null ? {} : { cleanup: cleanupRecord(daemonId, cleanup) }),
        }),
      );
    }
  }

  /** A transient database error must not turn a script that ran into one that failed. */
  private persist<T>(operation: () => Promise<T>): Promise<T> {
    return retryWithBackoff(operation, {
      policy: FINISH_BACKOFF,
      ...this.options.retry,
      onRetry: ({ attempt, error }) =>
        this.options.report(error, "workflow.script.persist.retry", { attempt }),
    });
  }

  private async finish(
    stepRunId: string,
    status: "succeeded" | "failed" | "timed_out",
    failureReason: string | undefined,
    output: ScriptStepResult,
  ): Promise<void> {
    await this.persist(async () => {
      const step = await this.options.database.updateWorkflowScriptStep(stepRunId, {
        status,
        output,
        ...(failureReason === undefined ? {} : { failureReason }),
        at: this.options.now(),
      });
      if (step?.status === "canceled")
        await this.options.database.setWorkflowScriptStepOutput(stepRunId, output);
    });
  }

  /** The JSON for HUB_EVENT_JSON: the same context an agent prompt gets for `paseo.context`. */
  private async eventJson(launch: ScriptStepLaunch): Promise<string | undefined> {
    const { run, step } = launch;
    let json: string;
    try {
      json = JSON.stringify(await this.eventContext(launch));
    } catch (error) {
      this.options.report(error, "workflow.script.context", {
        triggerRunId: run.id,
        stepId: step.id,
      });
      await this.options.failRun(
        run.id,
        error instanceof Error ? error.message : "trigger_context_unavailable",
        step.id,
      );
      return undefined;
    }
    if (Buffer.byteLength(json) > MAX_EVENT_JSON_BYTES) {
      await this.options.failRun(
        run.id,
        `The event data is larger than ${String(MAX_EVENT_JSON_BYTES)} bytes, which is too large to pass to a script.`,
        step.id,
      );
      return undefined;
    }
    return json;
  }

  private async eventContext(launch: ScriptStepLaunch): Promise<JsonValue> {
    const { run, stepRun } = launch;
    const triggerContext: unknown = run.triggerContext;
    const providerName =
      isObject(triggerContext) &&
      "provider" in triggerContext &&
      typeof triggerContext.provider === "string"
        ? triggerContext.provider
        : undefined;
    const provider = this.options.providers.find(({ name }) => name === providerName);
    if (provider?.materializeContext !== undefined) {
      return asTriggerContextValue(
        await provider.materializeContext({
          executionId: durableExecutionId({
            triggerRunId: run.id,
            configurationRevisionId: run.configurationRevisionId,
            triggerName: run.configuredTriggerName,
            workflowStepRunId: stepRun.id,
          }),
          organizationId: run.organizationId,
          projectId: run.projectId,
          providerEventReceiptId: run.providerEventReceiptId,
          triggerContext: run.triggerContext,
        }),
      );
    }
    // A manual run has no provider-side history to fetch; its own input is the event.
    if (providerName === "manual" && isObject(triggerContext) && "event" in triggerContext) {
      return asTriggerContextValue(triggerContext.event);
    }
    throw new Error("trigger_context_materializer_unavailable");
  }
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function workspaceRecord({ workspaceId }: ScriptStepLaunch) {
  return workspaceId === undefined ? {} : { workspace_id: workspaceId };
}

function triggerKey(run: AcceptedTriggerRunRecord): string {
  return `${run.projectId}\0${run.configuredTriggerName}`;
}

function chosenDaemonRecord({ chosenFromSeveral, daemonId }: ScriptStepLaunch) {
  return chosenFromSeveral === true ? { daemon_id: daemonId } : {};
}

function cleanupRecord(daemonId: string, target: ScriptCleanupTarget): ScriptStepCleanup {
  return {
    daemon_id: daemonId,
    cwd: target.cwd,
    name: target.name,
    ...(target.terminalId === undefined ? {} : { terminal_id: target.terminalId }),
    ...(target.workspaceId === undefined ? {} : { workspace_id: target.workspaceId }),
  };
}

/** The daemon an ended step's output says holds its terminal, from a handle or a pending record. */
function pendingDaemon(step: WorkflowStepRunRecord): string | undefined {
  return pendingTarget(step)?.daemonId;
}

function pendingTarget(
  step: WorkflowStepRunRecord,
): (ScriptCleanupTarget & { daemonId: string }) | undefined {
  // An agent step's output is whatever the agent produced, so its shape proves nothing.
  if (!isScriptStepRun(step)) return undefined;
  const result = readScriptStepResult(step.output);
  if (result?.cleanup !== undefined) {
    const { cleanup } = result;
    return {
      daemonId: cleanup.daemon_id,
      cwd: cleanup.cwd,
      name: cleanup.name,
      terminalId: cleanup.terminal_id,
      workspaceId: cleanup.workspace_id,
    };
  }
  const handle = readScriptStepHandle(step.output);
  if (handle === undefined) return undefined;
  return {
    daemonId: handle.daemon_id,
    cwd: handle.cwd,
    name: scriptTerminalName(step.id),
    terminalId: handle.terminal_id,
    workspaceId: handle.workspace_id,
  };
}

/** Says which deadline ended the script: its own, or the trigger's when that came first. */
function timeoutReason(configuredMs: number, effectiveMs: number): string {
  // The trigger deadline is measured from when the run was accepted, so a few milliseconds
  // shorter than the step's own limit is the step's limit.
  if (formatDuration(effectiveMs) === formatDuration(configuredMs) || effectiveMs >= configuredMs) {
    return `script timed out after ${formatDuration(configuredMs)}`;
  }
  return `script timed out after ${formatDuration(effectiveMs)}, when the trigger's deadline came first (the step allows ${formatDuration(configuredMs)})`;
}

function formatDuration(milliseconds: number): string {
  if (milliseconds >= 1_000) milliseconds = Math.round(milliseconds / 1_000) * 1_000;
  if (milliseconds % 3_600_000 === 0) return `${String(milliseconds / 3_600_000)}h`;
  if (milliseconds % 60_000 === 0) return `${String(milliseconds / 60_000)}m`;
  if (milliseconds % 1_000 === 0) return `${String(milliseconds / 1_000)}s`;
  return `${String(milliseconds)}ms`;
}

function slowWaitReporter({ run, step, daemonId }: ScriptStepLaunch) {
  return (wait: SlowWait) =>
    logger.warn(
      { triggerRunId: run.id, stepId: step.id, daemonId, ...wait },
      "script step waited too long",
    );
}
