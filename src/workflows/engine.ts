import { RunWorktreeSteps } from "../worktrees/steps.js";
import type { WorktreeDaemon } from "../worktrees/runtime.js";
import {
  decideRepeat,
  previousPass,
  REPEAT_EXHAUSTED_REASON,
  undecidedRepeat,
  type RepeatOutcome,
} from "./repeat.js";
import { retryDueAt, runHasStarted } from "./retry.js";
import { readScriptStepHandle, readScriptStepResult } from "./script-output.js";
import { parkWorkflowWakeup } from "./wakeup.js";
import { finishedSessionRotates } from "../agent-sessions/credentials.js";
import { agentKeyOf, type RoomClaim } from "../daemons/capacity-store.js";
import { DaemonCapacityGate } from "./daemon-capacity.js";
import { chooseDaemon, type DaemonChoiceTarget, type ListedDaemon } from "./daemon-choice.js";
import {
  DEFAULT_MAINTENANCE_INTERVAL_MS,
  DEFAULT_TERMINAL_RECOVERY_INTERVAL_MS,
  FULL_WORKER_CYCLE,
  WorkerCadence,
  type WorkerCycleWork,
} from "./worker-cadence.js";
import type { RunTimeline } from "../run-timeline/index.js";
import type { RunTimelineReconciler } from "../run-timeline/reconcile.js";
import { continuationKey } from "../triggers/continuation.js";
import { DatabaseUnavailableError, isTransientDatabaseError } from "../db/errors.js";
import { retryDiagnostic, retryWithBackoff, type RetryRuntime } from "../db/retry.js";
import type {
  AgentExecutionRecord,
  Database,
  DurableProviderEvent,
  MeterReservation,
  MeterReservationDenied,
  AcceptedTriggerRunRecord,
  ClaimedTerminalNotification,
  TriggerRunRecord,
  WorkflowWakeupRecord,
  WorkflowDeadlineRecovery,
} from "../db/types.js";
import type { AgentExecutionStatus } from "../db/schema.js";
import {
  isAgentStep,
  isRequestStep,
  isNotifyStep,
  isScriptStep,
  isWaitStep,
  type CompiledWaitStep,
  parseCompiledHubConfig,
  type CompiledAgentStep,
  type CompiledRequestStep,
  type CompiledNotifyStep,
  type CompiledStep,
  type CompiledScriptStep,
  type JsonPrimitive,
  type JsonValue,
} from "../config/compiler.js";
import { triggerDocumentName, type CompiledProjectConfiguration } from "../configuration/store.js";
import { logger as defaultLogger } from "../logger.js";
import { capturesReply, isReplyCaptureCandidate } from "./reply-capture.js";
import { classifyFailure, reportFailure, UpstreamFailure } from "../failures/index.js";
import {
  MAX_TERMINAL_NOTIFICATION_ATTEMPTS,
  nextTerminalNotificationAttempt,
} from "./terminal-notification-retry.js";
import { durableExecutionId } from "../daemons/lifecycle.js";
import { EntitlementDenied } from "../entitlements/catalog.js";
import { encodeEntitlementDenialFailureReason } from "../entitlements/denial.js";
import type { EntitlementsService } from "../entitlements/service.js";
import {
  buildLaunchMachineIntent,
  type LaunchMachineIntent,
} from "../dispatcher/launch-machine-intent.js";
import type {
  TriggerDispatchOutcome,
  TriggerEventName,
  TriggerHandler,
  ExternalTrigger,
  TriggerProvider,
  TriggerProviderMatch,
  AcceptedTriggerProviderMatch,
} from "../triggers/index.js";
import type { ProviderEventDropReasonCode } from "../triggers/drop-reason.js";
import { logProviderEventRouting } from "../triggers/audit.js";
import { ReactionQueue } from "./reaction-queue.js";
import { asTriggerContextValue, isAcceptedTriggerProviderMatch } from "../triggers/index.js";
import {
  ExpressionEvaluationError,
  evaluateExpression,
  expressionPathsInTemplate,
  renderExecutionTemplate,
  renderExpressionTemplate,
  type Expression,
  type ExpressionContext,
} from "./expression.js";
import type { WorktreeTarget } from "../config/index.js";
import type { Logger } from "pino";
import type { ScriptStepRunner } from "../daemons/terminals/script.js";
import type { DirectoryUse } from "../daemons/directory-use.js";
import {
  ScriptStepRuntime,
  type ScriptStepCredentials,
  type ScriptStepLaunch,
} from "./script-step.js";
import { createRequestSender, type SendRequest } from "./http-request.js";
import type { RequestCredentials } from "./request-credentials.js";
import { WaitStepRuntime, type WaitDecisionRequest, type WaitDecisionResult } from "./wait-step.js";
import { RequestStepRuntime } from "./request-step.js";
import type { NotifyRun } from "../alerts/notify.js";
import {
  CONCURRENCY_GROUP_INVALID_REASON,
  ConcurrencyGate,
  type ClaimedSlot,
} from "./concurrency.js";
import type { CompiledConcurrency } from "../config/concurrency.js";
import type { InvocationRejection } from "../triggers/invocation.js";
import { testOf } from "../reruns/delivery.js";
import { LimitsGate, RUN_COST_LIMIT_REASON } from "../limits/gate.js";
import { storedLimits, type CompiledLimits } from "../config/limits.js";
import { canControlRun, type RunStopActor, type StopRunResult } from "../triggers/run-stop.js";
import { DEFAULT_SCRIPT_LIMITS, type ScriptLimits } from "./script-limits.js";
import {
  DEFAULT_TERMINAL_NOTIFICATION_HOLD_MS,
  ABANDONED_TERMINAL_WARN_AT,
  DEFAULT_TERMINAL_NOTIFICATION_STOP_GRACE_MS,
  settlesWithin,
  TerminalNotificationLease,
} from "./terminal-lease.js";

const DEFAULT_WAKEUP_LEASE_MS = 30_000;
const DEFAULT_WORKER_INTERVAL_MS = 250;
/** How soon a run waiting for an agent's cost looks again. */
const COST_REPORT_POLL_MS = 1_000;
const TRIGGER_CONTEXT_MATERIALIZER_UNAVAILABLE_REASON = "trigger_context_materializer_unavailable";
const TRIGGER_CONTEXT_UNAVAILABLE_REASON = "trigger_context_unavailable";

type AcceptedWorkflowRun = Extract<
  Awaited<ReturnType<Database["findTriggerRunById"]>>,
  { outcome: "accepted" }
>;
type WorkflowStepRun = Awaited<ReturnType<Database["listWorkflowStepRunsForTriggerRun"]>>[number];
interface PreparedWorkflowWakeup {
  run: AcceptedWorkflowRun;
  configuration: CompiledProjectConfiguration;
  /** The trigger's name as its author wrote it, which is what the user sees for this run. */
  triggerName: string;
  trigger: CompiledProjectConfiguration["triggers"][number];
  steps: WorkflowStepRun[];
  next: WorkflowStepRun;
  step: CompiledProjectConfiguration["triggers"][number]["steps"][number];
  context: ExpressionContext;
  recoverPreHandoffDispatch: boolean;
  /** The workspace of the run's own worktree, once `configuration` points at it. */
  worktreeWorkspaceId?: string;
}

type RunCancellation = NonNullable<Awaited<ReturnType<Database["cancelTriggerRun"]>>>;
interface StepExecutionPlan {
  executionId: string;
  intent: LaunchMachineIntent;
  /** Every daemon the step could have run on. */
  wanted: readonly string[];
  startedAt: Date;
  deadlineAt: Date;
  idleDeadlineAt: Date;
}

type CreatedWorkflowExecution = Awaited<ReturnType<Database["createWorkflowStepExecution"]>>;
type WorkflowPreparation = Pick<
  PreparedWorkflowWakeup,
  "configuration" | "triggerName" | "trigger"
>;
type PendingWorkflowStep = Omit<
  PreparedWorkflowWakeup,
  "next" | "step" | "recoverPreHandoffDispatch"
>;
type ScriptLaunchSource = Pick<
  PreparedWorkflowWakeup,
  "run" | "configuration" | "context" | "steps" | "trigger" | "worktreeWorkspaceId"
>;
type AgentWakeup = Omit<PreparedWorkflowWakeup, "step"> & {
  step: CompiledAgentStep;
};

interface AcceptedRunTiming {
  configurationRevisionId: string;
  createdAt: Date;
  compiledTrigger: CompiledProjectConfiguration["triggers"][number];
  /** The slot a `skip` trigger's run is created holding. */
  concurrencySlot?: ClaimedSlot;
}

interface LinkWorkflowStepOptions {
  database: Database;
  triggerRunId: string;
  steps: readonly WorkflowStepRun[];
  stepRunId: string;
  executionId: string;
  intent: LaunchMachineIntent;
}

interface MaterializedStepIntentOptions {
  configuration: CompiledProjectConfiguration;
  triggerName: string;
  trigger: CompiledProjectConfiguration["triggers"][number];
  step: CompiledAgentStep;
  run: AcceptedWorkflowRun;
  context: ExpressionContext;
  stepRunId: string;
  deadlineAt: Date;
}

interface StepIntentOptions extends MaterializedStepIntentOptions {
  executionId: string;
}

export interface DurableWorkflowEngineOptions {
  database: Database | null;
  /** Required end to end so the executions meter can never be silently skipped. */
  entitlements: EntitlementsService | null;
  providers?: readonly TriggerProvider[];
  dispatchLaunchMachineIntent?: (intent: LaunchMachineIntent) => Promise<unknown>;
  dispatchableDaemonIds?: () => readonly string[];
  validateLaunchMachineIntent?: (intent: LaunchMachineIntent) => void;
  /** Runs script steps in daemon terminals. Without it a script step fails the run. */
  scriptRunner?: ScriptStepRunner;
  /** Reaches the daemons that give a run its own worktree. */
  daemonConnection?: (daemonId: string) => WorktreeDaemon | undefined;
  directories?: DirectoryUse;
  scriptCredentials?: ScriptStepCredentials;
  /** How many script steps may run at once. Defaults to 5 per daemon and 3 per trigger. */
  scriptLimits?: ScriptLimits | undefined;
  /** Resolves and ends the connection tokens a request step's headers name. */
  requestCredentials?: RequestCredentials | undefined;
  /** Replaces the HTTPS sender in tests. */
  sendRequest?: SendRequest | undefined;
  /** Sends a notify step's message to the trigger's alert destination. */
  notifyRun?: NotifyRun | undefined;
  configurationRevisionId?: string;
  leaseMs?: number;
  terminalNotificationHoldMs?: number;
  /** How long stop() waits for a terminal notification in flight before abandoning it. */
  terminalNotificationStopGraceMs?: number;
  workerIntervalMs?: number;
  /** How often the tick also recovers overdue deadlines and lost wakeups. */
  maintenanceIntervalMs?: number;
  /** How often the tick also looks for completion notifications that no event kicked. */
  terminalRecoveryIntervalMs?: number;
  now?: () => Date;
  onWorkflowDeadlineExceeded?: (recovery: WorkflowDeadlineRecovery) => Promise<void>;
  onWorkflowExecutionsTerminal?: (
    executionIds: readonly string[],
    retryStop?: boolean,
  ) => Promise<void>;
  onWorkflowRunAccepted?: (run: AcceptedTriggerRunRecord) => Promise<JsonValue | null | void>;
  onProgressRequested?: (run: AcceptedTriggerRunRecord) => void | Promise<void>;
  onWorkflowRunStarted?: (run: AcceptedTriggerRunRecord) => Promise<JsonValue | null | void>;
  onWorkflowRunTerminal?: (run: TriggerRunRecord) => Promise<JsonValue | null | void>;
  timeline?: RunTimeline;
  timelineReconciler?: RunTimelineReconciler;
  logger?: Pick<Logger, "warn" | "error">;
  /** Backoff timing for transient database failures. Tests inject `sleep` and `random`. */
  retry?: RetryRuntime;
}

export class DurableWorkflowEngine {
  private readonly logger: Pick<Logger, "warn" | "error">;
  private readonly leaseMs: number;
  private readonly terminalNotificationHoldMs: number;
  private readonly terminalNotificationStopGraceMs: number;
  private readonly abandonedTerminalNotifications = new Set<Promise<void>>();
  private readonly workerIntervalMs: number;
  private readonly cadence: WorkerCadence;
  private readonly now: () => Date;
  private readonly scripts: ScriptStepRuntime | undefined;
  private readonly worktrees: RunWorktreeSteps | undefined;
  private readonly requests: RequestStepRuntime | undefined;
  private readonly waits: WaitStepRuntime | undefined;
  private readonly concurrency: ConcurrencyGate | undefined;
  private readonly limits: LimitsGate | undefined;
  private readonly capacity: DaemonCapacityGate | undefined;
  private readonly background = new Set<Promise<void>>();
  private readonly reactions = new ReactionQueue();
  private workerTimer: NodeJS.Timeout | undefined;
  private processing: Promise<void> | undefined;
  private processingFull = false;
  private terminalNotificationProcessing: Promise<void> | undefined;
  private terminalNotificationLease: TerminalNotificationLease | undefined;
  private terminalNotificationRecoveryRequested = false;
  private stopped = false;

  constructor(private readonly options: DurableWorkflowEngineOptions) {
    this.logger = options.logger ?? defaultLogger;
    this.leaseMs = options.leaseMs ?? DEFAULT_WAKEUP_LEASE_MS;
    this.terminalNotificationHoldMs =
      options.terminalNotificationHoldMs ?? DEFAULT_TERMINAL_NOTIFICATION_HOLD_MS;
    this.terminalNotificationStopGraceMs =
      options.terminalNotificationStopGraceMs ?? DEFAULT_TERMINAL_NOTIFICATION_STOP_GRACE_MS;
    this.workerIntervalMs = options.workerIntervalMs ?? DEFAULT_WORKER_INTERVAL_MS;
    this.cadence = new WorkerCadence({
      maintenanceIntervalMs: options.maintenanceIntervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS,
      terminalRecoveryIntervalMs:
        options.terminalRecoveryIntervalMs ?? DEFAULT_TERMINAL_RECOVERY_INTERVAL_MS,
    });
    this.now = options.now ?? (() => new Date());
    const runtimes = this.createStepRuntimes(options.database);
    this.scripts = runtimes.scripts;
    this.worktrees = runtimes.worktrees;
    this.requests = runtimes.requests;
    this.waits = runtimes.waits;
    this.concurrency = runtimes.concurrency;
    this.limits = runtimes.limits;
    this.capacity = runtimes.capacity;
  }

  private createStepRuntimes(database: Database | null) {
    if (database === null) {
      return {
        scripts: undefined,
        worktrees: undefined,
        requests: undefined,
        waits: undefined,
        concurrency: undefined,
        limits: undefined,
        capacity: undefined,
      };
    }
    return {
      scripts: this.createScriptRuntime(database),
      worktrees: this.createWorktreeRuntime(database),
      requests: this.createRequestRuntime(database),
      waits: this.createWaitRuntime(database),
      concurrency: this.createConcurrencyGate(database),
      limits: new LimitsGate(database.limits, () => this.now()),
      capacity: this.createCapacityGate(database),
    };
  }

  private createCapacityGate(database: Database): DaemonCapacityGate {
    return new DaemonCapacityGate({
      store: database.capacity,
      now: () => this.now(),
      dispatchableDaemonIds: this.options.dispatchableDaemonIds,
      release: (runId, now, lease, retryAt) =>
        database.releaseWorkflowWakeup(runId, now, lease, retryAt),
      wake: (runId) => database.wakeWorkflowRun(runId, this.now()),
    });
  }

  private createConcurrencyGate(database: Database): ConcurrencyGate {
    return new ConcurrencyGate({
      store: database.concurrency,
      now: () => this.now(),
      cancel: (newer, runId) => this.cancelSupersededRun(database, newer.organizationId, runId),
      wake: (runId) => database.wakeWorkflowRun(runId, this.now()),
    });
  }

  /** A run other runs share an agent session with is left to finish. */
  private async cancelSupersededRun(
    database: Database,
    organizationId: string,
    runId: string,
  ): Promise<boolean> {
    const cancellation = await database.cancelTriggerRun({
      organizationId,
      triggerRunId: runId,
      confirmedPeerCount: 0,
    });
    if (cancellation?.transitioned !== true) return false;
    await this.notifyWorkflowRunTerminal(cancellation.run);
    await this.stopCanceledExecutions(runId, cancellation);
    return true;
  }

  /** The wakeup's next step, once the trigger's concurrency limit lets the run have it. */
  private async prepareAdmittedWakeup(
    database: Database,
    wakeup: WorkflowWakeupRecord,
  ): Promise<PreparedWorkflowWakeup | "deferred" | undefined> {
    const prepared = await this.prepareUnlessScriptActive(wakeup);
    if (prepared === undefined || prepared === "deferred") return prepared;
    const { run, step } = prepared;
    const admission = await this.concurrency?.admit(prepared);
    if (admission === undefined || admission.kind === "start") return prepared;
    if (admission.kind === "retry") {
      const lease = wakeup.leaseExpiresAt;
      if (lease !== null) {
        await database.releaseWorkflowWakeup(run.id, this.now(), lease, admission.at);
      }
      return "deferred";
    }
    this.report(admission.error, "workflow.concurrency.group", {
      triggerRunId: run.id,
    });
    const failed = await database.failWorkflowRun(
      run.id,
      "failed",
      CONCURRENCY_GROUP_INVALID_REASON,
      step.id,
    );
    if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
    return undefined;
  }

  private createRequestRuntime(database: Database): RequestStepRuntime {
    return new RequestStepRuntime({
      database,
      send: this.options.sendRequest ?? createRequestSender(),
      credentials: this.options.requestCredentials,
      notify: this.options.notifyRun,
      now: () => this.now(),
      report: (error, operation, diagnostic) => this.report(error, operation, diagnostic),
      failRun: async (triggerRunId, reason, stepId) => {
        const failed = await database.failWorkflowRun(triggerRunId, "failed", reason, stepId);
        if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      },
      notifyStarted: async (triggerRunId) => {
        const started = await database.findTriggerRunById(triggerRunId);
        if (started?.outcome === "accepted") await this.deliverWorkflowRunStarted(started);
      },
      retry: this.options.retry,
      timeline: this.options.timeline,
    });
  }

  private createWaitRuntime(database: Database): WaitStepRuntime {
    return new WaitStepRuntime({
      database,
      send: this.options.sendRequest ?? createRequestSender(),
      credentials: this.options.requestCredentials,
      now: () => this.now(),
      report: (error, operation, diagnostic) => this.report(error, operation, diagnostic),
      failRun: async (triggerRunId, reason, stepId) => {
        const failed = await database.failWorkflowRun(triggerRunId, "failed", reason, stepId);
        if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      },
      notifyStarted: async (triggerRunId) => {
        const started = await database.findTriggerRunById(triggerRunId);
        if (started?.outcome === "accepted") await this.deliverWorkflowRunStarted(started);
      },
      timeline: this.options.timeline,
    });
  }

  private requireWaitRuntime(): WaitStepRuntime {
    if (this.waits === undefined) {
      throw new Error("workflow engine invariant: wait runtime is not configured");
    }
    return this.waits;
  }

  /** Resolves once no CI wait is being read. */
  waitReadsSettled(): Promise<void> {
    return this.waits?.settled() ?? Promise.resolve();
  }

  async decideWaitStep(request: WaitDecisionRequest): Promise<WaitDecisionResult> {
    if (this.options.database === null) throw new DatabaseUnavailableError();
    return this.requireWaitRuntime().decide(request);
  }

  private async startWaitStep(
    prepared: PreparedWorkflowWakeup,
    step: CompiledWaitStep,
    wakeup: WorkflowWakeupRecord,
  ): Promise<"deferred" | undefined> {
    return this.requireWaitRuntime().start(
      {
        run: prepared.run,
        step,
        stepRun: prepared.next,
        context: prepared.context,
        runAlreadyStarted: runHasStarted(prepared.steps),
      },
      wakeup,
    );
  }

  private requireScriptRuntime(): ScriptStepRuntime {
    const scripts = this.scripts;
    if (scripts === undefined) {
      throw new Error("workflow engine invariant: script runtime is not configured");
    }
    return scripts;
  }

  private createWorktreeRuntime(database: Database): RunWorktreeSteps {
    return new RunWorktreeSteps({
      database,
      connection: (daemonId) => this.options.daemonConnection?.(daemonId),
      dispatchableDaemonIds: this.options.dispatchableDaemonIds,
      configuration: async (run) => (await this.configurationForRun(run)).configuration,
      now: () => this.now(),
      report: (error, operation, diagnostic) => this.report(error, operation, diagnostic),
      failRun: async (triggerRunId, reason, stepId) => {
        const failed = await database.failWorkflowRun(triggerRunId, "failed", reason, stepId);
        if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      },
    });
  }

  private createScriptRuntime(database: Database): ScriptStepRuntime {
    return new ScriptStepRuntime({
      database,
      runner: this.options.scriptRunner,
      directories: this.options.directories,
      credentials: this.options.scriptCredentials,
      providers: this.options.providers ?? [],
      limits: this.options.scriptLimits ?? DEFAULT_SCRIPT_LIMITS,
      retry: this.options.retry,
      ...(this.options.timeline === undefined ? {} : { timeline: this.options.timeline }),
      now: () => this.now(),
      dispatchableDaemonIds: this.options.dispatchableDaemonIds,
      report: (error, operation, diagnostic) => this.report(error, operation, diagnostic),
      failRun: async (triggerRunId, reason, stepId) => {
        const failed = await database.failWorkflowRun(triggerRunId, "failed", reason, stepId);
        if (failed?.transitioned !== true) return;
        await this.notifyWorkflowRunTerminal(failed.run);
        await database.deleteWorkflowWakeup(triggerRunId);
      },
      notifyStarted: async (triggerRunId) => {
        const started = await database.findTriggerRunById(triggerRunId);
        if (started?.outcome === "accepted") await this.deliverWorkflowRunStarted(started);
      },
    });
  }

  start(): void {
    this.stopped = false;
    if (this.workerTimer !== undefined) return;
    this.cadence.reset();
    this.workerTimer = setInterval(() => this.startProcessing(), this.workerIntervalMs);
    this.workerTimer.unref();
    this.startProcessing();
  }

  private startProcessing(): void {
    void this.runCycle(this.cadence.due(Date.now())).catch((error: unknown) => {
      this.report(error, "workflow.worker.recover");
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.terminalNotificationLease?.stop();
    if (this.workerTimer !== undefined) clearInterval(this.workerTimer);
    this.workerTimer = undefined;
    await this.processing;
    await this.scripts?.stop();
    await this.worktrees?.stop();
    await this.requests?.stop();
    await this.waits?.stop();
    await Promise.all(this.background);
    await this.awaitTerminalNotificationsOnStop();
  }

  private async awaitTerminalNotificationsOnStop(): Promise<void> {
    const processing = this.terminalNotificationProcessing;
    if (processing === undefined) return;
    if (await settlesWithin(processing, this.terminalNotificationStopGraceMs)) return;
    this.report(
      new Error("Terminal notification handler still running at engine stop; abandoning it"),
      "workflow.notification.terminal.stop_grace",
      { abandonedPending: this.abandonedTerminalNotifications.size },
    );
  }

  /**
   * Stops script terminals left behind on a daemon: the ones a pending record names, and any
   * other script terminal in those directories that no running step owns. Then removes the
   * worktrees of ended runs there. Call it when the daemon connects.
   */
  async sweepScriptTerminals(daemonId: string): Promise<void> {
    await this.scripts?.sweep(daemonId);
    await this.worktrees?.sweep(daemonId);
  }

  private runInBackground(work: Promise<void>, operation: string): Promise<void> {
    const tracked = work
      .catch((error: unknown) => this.report(error, operation))
      .finally(() => this.background.delete(tracked));
    this.background.add(tracked);
    return tracked;
  }

  async stopRun(
    actor: RunStopActor,
    runId: string,
    confirmedPeerCount?: number,
    retryAttemptId?: string,
  ): Promise<StopRunResult> {
    const database = this.options.database;
    if (database === null) throw new DatabaseUnavailableError();
    const existing = await database.findTriggerRunForOrganization(actor.organizationId, runId);
    if (existing === undefined) return { status: "run_not_found" };
    if (!canControlRun(actor, existing)) return { status: "forbidden" };
    const cancellation = await database.cancelTriggerRun({
      organizationId: actor.organizationId,
      triggerRunId: runId,
      stoppedByUserId: actor.userId,
      confirmedPeerCount,
      retryAttemptId,
    });
    if (cancellation === undefined) return { status: "run_not_found" };
    if (cancellation.conflict !== undefined)
      return {
        status: "conflict",
        otherAttachedRunCount: cancellation.conflict,
      };
    return this.finishRunStop(database, actor, runId, cancellation);
  }

  private async finishRunStop(
    database: Database,
    actor: RunStopActor,
    runId: string,
    cancellation: RunCancellation,
  ): Promise<StopRunResult> {
    if (cancellation.transitioned) {
      await this.notifyWorkflowRunTerminal(cancellation.run);
      await this.stopCanceledExecutions(runId, cancellation);
    } else if (cancellation.executionIds.length > 0) {
      await this.runInBackground(
        this.options.onWorkflowExecutionsTerminal?.(cancellation.executionIds, true) ??
          Promise.resolve(),
        "workflow.agent.stop",
      );
    }
    return this.readStoppedRunResult(database, actor, runId, cancellation);
  }

  private async readStoppedRunResult(
    database: Database,
    actor: RunStopActor,
    runId: string,
    cancellation: RunCancellation,
  ): Promise<StopRunResult> {
    const runStatus = cancellation.run.status;
    const details =
      runStatus === "canceled"
        ? await database.readRunStopDetails(actor.organizationId, runId)
        : undefined;
    return {
      status: "stopped",
      runId,
      runStatus,
      cleanupState: details?.cleanupState ?? "not_needed",
      ...(details?.cleanupState === "confirmed" && details.coalesced
        ? { coalesced: true as const }
        : {}),
    };
  }

  private stopCanceledExecutions(runId: string, cancellation: RunCancellation) {
    return Promise.all([
      this.runInBackground(
        (this.scripts?.stopRun(runId) ?? Promise.resolve()).then(() =>
          this.worktrees?.release(runId),
        ),
        "workflow.script.stop",
      ),
      this.runInBackground(
        this.requests?.stopRun(runId) ?? Promise.resolve(),
        "workflow.request.stop",
      ),
      this.runInBackground(this.waits?.stopRun(runId) ?? Promise.resolve(), "workflow.wait.stop"),
      this.runInBackground(
        this.options.onWorkflowExecutionsTerminal?.(cancellation.executionIds) ?? Promise.resolve(),
        "workflow.agent.stop",
      ),
    ]);
  }

  async enqueue(trigger: DurableProviderEvent): Promise<TriggerDispatchOutcome> {
    const database = this.options.database;
    if (database === null) throw new DatabaseUnavailableError();
    const receiptMarked = async () => {
      const receipt = await database.findProviderEventReplayMetadata(trigger.organizationId, {
        id: trigger.providerEventReceiptId,
      });
      return receipt?.payloadExpiryState != null;
    };
    const replay = {
      providerEventReceiptId: trigger.providerEventReceiptId,
      replayed: true,
    } as const;
    if (await receiptMarked()) return replay;
    const selection = await collectProviderMatches(
      this.options.providers ?? [],
      trigger,
      receiptMarked,
    );
    if (selection === null) return replay;
    const { matches, dropReason } = selection;
    if (matches.length === 0) return this.dropProviderEvent(database, trigger, dropReason);
    const createdAt = this.now();
    const replays = await Promise.all(
      matches.map((match) => this.createMatchedRun(database, trigger, match, createdAt)),
    );
    if (replays.some(Boolean))
      return {
        providerEventReceiptId: trigger.providerEventReceiptId,
        replayed: true,
      };
    logProviderEventRouting({
      source: trigger.source,
      deliveryId: trigger.deliveryId,
      receiptId: trigger.providerEventReceiptId,
      projectId: trigger.projectId,
      triggerNames: matches.map((match) => match.triggerName),
      acceptedCount: matches.filter(isAcceptedTriggerProviderMatch).length,
      rejectedCount: matches.filter((match) => match.invocation.status === "rejected").length,
    });
    return { providerEventReceiptId: trigger.providerEventReceiptId };
  }

  /** What the providers make of a stored event, without recording anything about it. */
  async previewMatches(trigger: ExternalTrigger) {
    const selection = await collectProviderMatches(
      this.options.providers ?? [],
      trigger,
      async () => false,
    );
    return selection ?? { matches: [], dropReason: "no_trigger_for_source" as const };
  }

  /**
   * Starts a run for a match the caller has already decided on, without asking any provider or
   * filter. Running a past run again is the one such caller.
   */
  async acceptDecidedRun(
    trigger: DurableProviderEvent,
    match: AcceptedTriggerProviderMatch,
    configurationRevisionId: string,
  ): Promise<void> {
    const database = this.options.database;
    if (database === null) throw new DatabaseUnavailableError();
    await this.createAcceptedMatchRun(database, trigger, match, {
      configurationRevisionId,
      createdAt: this.now(),
    });
  }

  private async dropProviderEvent(
    database: Database,
    trigger: DurableProviderEvent,
    dropReason: ProviderEventDropReasonCode,
  ): Promise<TriggerDispatchOutcome> {
    const dropped = await database.markProviderEventDropped(
      trigger.providerEventReceiptId,
      dropReason,
      trigger.organizationId,
    );
    if (!dropped)
      return {
        providerEventReceiptId: trigger.providerEventReceiptId,
        replayed: true,
      };
    logProviderEventRouting({
      source: trigger.source,
      deliveryId: trigger.deliveryId,
      receiptId: trigger.providerEventReceiptId,
      projectId: trigger.projectId,
      triggerNames: [],
      acceptedCount: 0,
      rejectedCount: 0,
      dropReason,
    });
    return { providerEventReceiptId: trigger.providerEventReceiptId };
  }

  private async createMatchedRun(
    database: Database,
    trigger: DurableProviderEvent,
    match: TriggerProviderMatch,
    createdAt: Date,
  ): Promise<boolean> {
    const configurationRevisionId =
      match.configurationRevisionId ?? this.options.configurationRevisionId;
    if (configurationRevisionId === undefined)
      throw new Error("workflow_configuration_revision_required");
    if (match.invocation.status === "rejected") {
      const rejected = await database.createRejectedTriggerRun(
        {
          organizationId: trigger.organizationId,
          projectId: trigger.projectId,
          configurationRevisionId,
          providerEventReceiptId: trigger.providerEventReceiptId,
          configuredTriggerName: match.triggerName,
          prompt: match.invocation.prompt,
          inputs: match.invocation.inputs,
          triggerContext: match.triggerContext,
          outputContext: match.outputContext,
          rejection: match.invocation.rejection,
          createdAt,
        },
        "acknowledge",
      );
      return "receiptReplay" in rejected;
    }
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("accepted workflow match required");
    return this.createAcceptedMatchRun(database, trigger, match, {
      configurationRevisionId,
      createdAt,
    });
  }

  private async createAcceptedMatchRun(
    database: Database,
    trigger: DurableProviderEvent,
    acceptedMatch: AcceptedTriggerProviderMatch,
    timing: { configurationRevisionId: string; createdAt: Date },
  ): Promise<boolean> {
    const configuration = asProjectConfiguration(parseCompiledHubConfig(acceptedMatch.hubConfig));
    const compiledTrigger = configuration.triggers.find(
      (candidate) => candidate.name === acceptedMatch.triggerName,
    );
    if (compiledTrigger === undefined)
      throw new Error(`compiled trigger not found: ${acceptedMatch.triggerName}`);
    const admission = { ...timing, compiledTrigger };
    const { concurrency } = compiledTrigger;
    // A test run is asked for by a person, who wants to see it run.
    if (concurrency?.whenFull === "skip" && testOf(trigger.deliveryId) === undefined) {
      return this.admitUnlessBusy(database, trigger, acceptedMatch, { ...admission, concurrency });
    }
    return this.admitRun(database, trigger, acceptedMatch, admission);
  }

  private async admitRun(
    database: Database,
    trigger: DurableProviderEvent,
    match: AcceptedTriggerProviderMatch,
    admission: AcceptedRunTiming,
  ): Promise<boolean> {
    const { limits } = admission.compiledTrigger;
    if (limits !== undefined && this.limits !== undefined) {
      return this.admitLimitedRun(database, trigger, match, { ...admission, limits });
    }
    return this.startAcceptedRun(database, trigger, match, admission);
  }

  /** Records a skip, and starts nothing, when the trigger's concurrency slots are all taken. */
  private async admitUnlessBusy(
    database: Database,
    trigger: DurableProviderEvent,
    match: AcceptedTriggerProviderMatch,
    admission: AcceptedRunTiming & { concurrency: CompiledConcurrency },
  ): Promise<boolean> {
    const gate = this.concurrency;
    if (gate === undefined) return this.admitRun(database, trigger, match, admission);
    // A delivery seen before keeps its first answer, whatever is running now.
    const earlier = await database.findTriggerRunForReceipt(
      trigger.organizationId,
      trigger.projectId,
      trigger.providerEventReceiptId,
      match.triggerName,
    );
    if (earlier !== undefined) {
      return earlier.outcome === "rejected"
        ? false
        : this.startAcceptedRun(database, trigger, match, admission);
    }
    const context = arrivalContext(match, admission.compiledTrigger.values);
    return gate.arrive(
      { projectId: trigger.projectId, concurrency: admission.concurrency, context },
      (verdict) =>
        "rejection" in verdict
          ? this.recordRefusedRun(database, trigger, match, {
              ...admission,
              rejection: verdict.rejection,
            })
          : this.admitRun(database, trigger, match, {
              ...admission,
              ...(verdict.slot === undefined ? {} : { concurrencySlot: verdict.slot }),
            }),
    );
  }

  private async recordRefusedRun(
    database: Database,
    trigger: DurableProviderEvent,
    match: AcceptedTriggerProviderMatch,
    refusal: AcceptedRunTiming & { rejection: InvocationRejection },
  ): Promise<boolean> {
    const rejected = await database.createRejectedTriggerRun(
      {
        organizationId: trigger.organizationId,
        projectId: trigger.projectId,
        configurationRevisionId: refusal.configurationRevisionId,
        providerEventReceiptId: trigger.providerEventReceiptId,
        configuredTriggerName: match.triggerName,
        prompt: match.invocation.prompt,
        inputs: match.invocation.inputs,
        triggerContext: match.triggerContext,
        outputContext: match.outputContext,
        rejection: refusal.rejection,
        createdAt: refusal.createdAt,
      },
      "acknowledge",
    );
    return "receiptReplay" in rejected;
  }

  private async admitLimitedRun(
    database: Database,
    trigger: DurableProviderEvent,
    match: AcceptedTriggerProviderMatch,
    admission: AcceptedRunTiming & { limits: CompiledLimits },
  ): Promise<boolean> {
    // A delivery seen before keeps its first answer, whatever the limits say now.
    const earlier = await database.findTriggerRunForReceipt(
      trigger.organizationId,
      trigger.projectId,
      trigger.providerEventReceiptId,
      match.triggerName,
    );
    if (earlier !== undefined) {
      return earlier.outcome === "rejected"
        ? false
        : this.startAcceptedRun(database, trigger, match, admission);
    }
    const gate = this.limits;
    if (gate === undefined) throw new Error("workflow engine invariant: limits are not configured");
    return gate.admit(
      {
        projectId: trigger.projectId,
        revisionId: admission.configurationRevisionId,
        limits: admission.limits,
        test: testOf(trigger.deliveryId) !== undefined,
      },
      async (rejection) => {
        if (rejection === undefined) {
          return this.startAcceptedRun(database, trigger, match, admission);
        }
        return this.recordRefusedRun(database, trigger, match, { ...admission, rejection });
      },
    );
  }

  private async startAcceptedRun(
    database: Database,
    trigger: DurableProviderEvent,
    acceptedMatch: AcceptedTriggerProviderMatch,
    { configurationRevisionId, createdAt, compiledTrigger, concurrencySlot }: AcceptedRunTiming,
  ): Promise<boolean> {
    const runDeadline = new Date(createdAt.getTime() + compiledTrigger.maxRuntimeMs);
    // Accepting a trigger reserves nothing: a trigger can skip every step, and multi-step
    // workflows create several executions. Metering happens per execution, at creation time
    // (see processWakeup), so the meter is genuinely per-execution and atomic with the work.
    const created = await database.createAcceptedTriggerRun(
      {
        organizationId: trigger.organizationId,
        projectId: trigger.projectId,
        configurationRevisionId,
        providerEventReceiptId: trigger.providerEventReceiptId,
        configuredTriggerName: acceptedMatch.triggerName,
        prompt: acceptedMatch.invocation.prompt,
        inputs: acceptedMatch.invocation.inputs,
        triggerContext: acceptedMatch.triggerContext,
        outputContext: acceptedMatch.outputContext,
        ...(compiledTrigger.replyMessage === true ? { replyMessage: true } : {}),
        conversation: acceptedMatch.conversation,
        deadlineAt: runDeadline,
        stepIds: compiledTrigger.steps.map((step) => step.id),
        createdAt,
        ...(concurrencySlot === undefined ? {} : { concurrencySlot }),
      },
      "acknowledge",
    );
    if (!created.created) return "receiptReplay" in created;
    if (compiledTrigger.progressMessage === true) {
      try {
        await this.options.onProgressRequested?.(created.run);
      } catch {
        this.logger.warn({ triggerRunId: created.run.id }, "could not request run progress");
      }
    }
    await this.deliverWorkflowRunAccepted(created.run);
    return false;
  }

  /** Runs every recovery step, as a direct caller expects. The worker tick runs a cheaper cycle. */
  processAvailable(): Promise<void> {
    const inFlight = this.processing;
    if (inFlight === undefined || this.processingFull) return this.runCycle(FULL_WORKER_CYCLE);
    // A cheap tick is running; wait for it so this caller still gets every recovery step.
    return inFlight.then(
      () => this.processAvailable(),
      () => this.processAvailable(),
    );
  }

  private async runCycle(work: WorkerCycleWork): Promise<void> {
    if (this.options.database === null || this.stopped) return;
    if (this.processing !== undefined) return this.processing;
    this.cadence.started(work, Date.now());
    this.processingFull = work.maintenance && work.terminalRecovery;
    this.processing = this.processAvailableImpl(work).finally(() => {
      this.processing = undefined;
    });
    return this.processing;
  }

  private async processAvailableImpl(work: WorkerCycleWork): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    await this.recoverBeforeClaim(database, work);
    const visited: string[] = [];
    let claimed = false;
    try {
      while (!this.stopped) {
        const wakeup = await database.claimWorkflowWakeup(this.now(), this.leaseMs, {
          excludedRunIds: visited,
          dispatchableDaemonIds: this.options.dispatchableDaemonIds?.() ?? [],
        });
        if (wakeup === undefined) return;
        claimed = true;
        await this.processClaimed(wakeup, visited);
      }
    } finally {
      // A claimed wakeup may have deleted a completion wake, so recovery runs again next tick.
      if (claimed) this.cadence.expediteMaintenance();
    }
  }

  private async processClaimed(wakeup: WorkflowWakeupRecord, visited: string[]): Promise<void> {
    try {
      if ((await this.processWakeupWithRetry(wakeup)) === "deferred") {
        visited.push(wakeup.triggerRunId);
      }
    } catch (error) {
      this.report(error, "workflow.wakeup.process", {
        triggerRunId: wakeup.triggerRunId,
        ...retryDiagnostic(error),
      });
    }
  }

  private async recoverBeforeClaim(database: Database, work: WorkerCycleWork): Promise<void> {
    if (work.maintenance) await this.recoverWorkflowDeadlines(this.now());
    if (work.terminalRecovery) this.kickTerminalNotificationRecovery();
    this.scripts?.sweepIfDue();
    this.worktrees?.sweepIfDue();
    if (work.maintenance) {
      await database.recoverWorkflowWakeups(this.now(), [
        ...(this.scripts?.activeRunIds() ?? []),
        ...(this.requests?.activeRunIds() ?? []),
      ]);
    }
  }

  /**
   * A pool timeout, a reset connection or a deadlock says nothing about the run, so the wakeup is
   * tried again with backoff. Each attempt after the first runs as a reclaimed lease does:
   * a step whose execution was created but never handed to a daemon is dispatched again, which
   * the durable execution id makes safe. Once the attempts are used up the error goes to the
   * caller, the wakeup stays leased, and the next lease expiry picks it up.
   */
  private processWakeupWithRetry(wakeup: WorkflowWakeupRecord): Promise<"deferred" | void> {
    return retryWithBackoff(
      (attempt) =>
        this.processWakeup(attempt === 1 ? wakeup : { ...wakeup, leasedBeforeClaim: true }),
      {
        ...this.options.retry,
        isRetryable: (error) => !this.stopped && isTransientDatabaseError(error),
        onRetry: ({ attempt, delayMs }) => {
          this.logger.warn(
            {
              triggerRunId: wakeup.triggerRunId,
              attempt,
              delayMs: Math.round(delayMs),
            },
            "workflow wakeup hit a transient database error and will be retried",
          );
        },
      },
    );
  }

  private async processWakeup(wakeup: WorkflowWakeupRecord): Promise<"deferred" | void> {
    const database = this.options.database;
    if (database === null) return;
    const prepared = await this.prepareAdmittedWakeup(database, wakeup);
    if (prepared === undefined || prepared === "deferred") return prepared;
    const { run, trigger, step, context } = prepared;
    let shouldRun = true;
    try {
      shouldRun =
        step.condition === undefined || truthy(evaluateExpression(step.condition, context));
    } catch (error) {
      return this.failStepCondition(database, run, step, error);
    }
    if (!(await this.recordRunValues(run, trigger.values, step.id, context))) return;
    if (!shouldRun) {
      await database.markWorkflowStepSkipped(run.id, step.id, "condition_false");
      return;
    }
    return this.runStep(database, prepared, wakeup);
  }

  /** Starts the step, in the run's own worktree when the run has one. */
  private async runStep(
    database: Database,
    prepared: PreparedWorkflowWakeup,
    wakeup: WorkflowWakeupRecord,
  ): Promise<"deferred" | void> {
    const placed = await this.inRunWorktree(prepared, wakeup);
    if (placed === "deferred") return "deferred";
    if (placed === "failed") return;
    const { step } = placed;
    if (!isAgentStep(step)) return this.startHubStep(placed, step, wakeup);
    return this.processAgentStep(database, wakeup, { ...placed, step });
  }

  /** The step as it runs in the run's own worktree, for a run which has one. */
  private async inRunWorktree(
    prepared: PreparedWorkflowWakeup,
    wakeup: WorkflowWakeupRecord,
  ): Promise<PreparedWorkflowWakeup | "deferred" | "failed"> {
    if (this.worktrees === undefined) return prepared;
    return this.worktrees.place(prepared, wakeup);
  }

  /** The steps Hub runs or holds itself, with no agent. */
  private startHubStep(
    prepared: PreparedWorkflowWakeup,
    step: Exclude<CompiledStep, CompiledAgentStep>,
    wakeup: WorkflowWakeupRecord,
  ): Promise<"deferred" | undefined> {
    if (isScriptStep(step)) return this.startScriptStep(prepared, step, wakeup);
    if (isRequestStep(step) || isNotifyStep(step)) {
      return this.startRequestStep(prepared, step, wakeup);
    }
    return this.startWaitStep(prepared, step, wakeup);
  }

  private async failStepCondition(
    database: Database,
    run: AcceptedWorkflowRun,
    step: PreparedWorkflowWakeup["step"],
    error: unknown,
  ): Promise<void> {
    const reason = error instanceof Error ? error.message : "workflow_condition_evaluation_failed";
    this.report(error, "workflow.condition.evaluate", {
      triggerRunId: run.id,
      stepId: step.id,
    });
    const failed = await database.failWorkflowRun(run.id, "failed", reason, step.id);
    if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
  }

  private async processAgentStep(
    database: Database,
    wakeup: WorkflowWakeupRecord,
    prepared: AgentWakeup,
  ): Promise<"deferred" | void> {
    const { configuration, triggerName, trigger, run, step, context, next } = prepared;
    if ((await this.capacity?.stillWaiting(next, wakeup)) === true) return "deferred";
    const startedAt = this.now();
    const deadlineAt = new Date(
      Math.min(run.deadlineAt.getTime(), startedAt.getTime() + step.maxRuntimeMs),
    );
    const idleDeadlineAt = new Date(
      Math.min(
        run.deadlineAt.getTime(),
        deadlineAt.getTime(),
        startedAt.getTime() + step.idleTimeoutMs,
      ),
    );
    const preparedIntent = await this.buildMaterializedStepIntentOrFail({
      configuration,
      triggerName,
      trigger,
      step,
      run,
      context,
      stepRunId: next.id,
      deadlineAt,
    });
    if (preparedIntent === undefined) return;
    const { executionId, intent, wanted } = preparedIntent;
    if (await this.deferUnavailableDispatch(intent, wakeup)) {
      await database.capacity.markOffline(next.id, wanted);
      return "deferred";
    }
    if (await this.failInvalidLaunchIntent(database, run, step, intent)) return;
    const created = await this.createStepExecution(database, prepared, {
      executionId,
      intent,
      wanted,
      startedAt,
      deadlineAt,
      idleDeadlineAt,
    });
    if (created.daemonFull !== undefined) {
      await this.capacity?.hold(wakeup, created.daemonFull);
      return "deferred";
    }
    await this.capacity?.started(created.nextForDaemon);
    return this.finishAgentStepCreation(database, prepared, created, intent);
  }

  /** Creates the execution, metered, if its daemon has room for it. */
  private async createStepExecution(
    database: Database,
    { run, step, next }: AgentWakeup,
    { executionId, intent, wanted, startedAt, deadlineAt, idleDeadlineAt }: StepExecutionPlan,
  ): Promise<CreatedWorkflowExecution> {
    const reservation = await this.reserveExecution(run.organizationId);
    return database.createWorkflowStepExecution({
      triggerRunId: run.id,
      stepId: step.id,
      ordinal: next.ordinal,
      executionId,
      execution: {
        id: executionId,
        organizationId: run.organizationId,
        projectId: run.projectId,
        machineId: null,
        daemonId: null,
        triggerContext: run.triggerContext,
        outputContext: run.outputContext,
        configurationRevisionId: run.configurationRevisionId,
        deadlineAt,
        idleDeadlineAt,
        startedAt,
        workflowStepRunId: next.id,
        launchIntent: intent,
      },
      reservation,
      room: roomClaim(run, next.id, intent, wanted),
    });
  }

  private async finishAgentStepCreation(
    database: Database,
    prepared: AgentWakeup,
    created: CreatedWorkflowExecution,
    intent: LaunchMachineIntent,
  ): Promise<void> {
    const { run, step, steps, next, recoverPreHandoffDispatch } = prepared;
    if (await this.failDeniedReservation(database, run, step, created.reservationDenied)) return;
    if (created.execution === undefined) {
      await database.deleteWorkflowWakeup(run.id);
      return;
    }
    await this.linkWorkflowStepAndNotifyStart({
      database,
      triggerRunId: run.id,
      steps,
      stepRunId: next.id,
      executionId: created.execution.id,
      intent,
    });
    if (!created.created) {
      await this.handleExistingWorkflowExecution(
        created.execution,
        next.id,
        recoverPreHandoffDispatch,
      );
      await database.deleteWorkflowWakeup(run.id);
      return;
    }
    await this.dispatchWorkflowExecution(intent, created.execution.id, next.id);
    await database.deleteWorkflowWakeup(run.id);
  }

  /** Stores the routing values composed so far. Fails the run, and says so, when they cannot be. */
  private async recordRunValues(
    run: AcceptedWorkflowRun,
    values: Readonly<Record<string, Expression>>,
    stepId: string,
    context: ExpressionContext,
  ): Promise<boolean> {
    const database = this.options.database;
    try {
      const composedValues = composeValuesIfAvailable(values, context);
      if (composedValues !== undefined) {
        await requireWorkflowDatabase(database).updateTriggerRunValues(run.id, composedValues);
      }
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "workflow_value_evaluation_failed";
      this.report(error, "workflow.values.evaluate", {
        triggerRunId: run.id,
        stepId,
      });
      const failed = await requireWorkflowDatabase(database).failWorkflowRun(
        run.id,
        "failed",
        reason,
        stepId,
      );
      if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      return false;
    }
  }

  private async dispatchWorkflowExecution(
    intent: LaunchMachineIntent,
    expectedExecutionId: string,
    stepRunId: string,
  ): Promise<void> {
    const result = await this.dispatch(intent);
    const execution = await this.executionFromResult(result, intent, stepRunId);
    if (execution.id !== expectedExecutionId) {
      throw new Error(`durable dispatch returned a different execution: ${execution.id}`);
    }
    await this.finishPersistedExecution(execution);
  }

  private async deferUnavailableDispatch(
    intent: LaunchMachineIntent,
    wakeup: WorkflowWakeupRecord,
  ): Promise<boolean> {
    const daemonId = intent.environment.daemonId;
    if (this.options.dispatchableDaemonIds?.().includes(daemonId) !== false) return false;
    await parkWorkflowWakeup(
      requireWorkflowDatabase(this.options.database),
      wakeup,
      daemonId,
      this.now(),
    );
    return true;
  }

  private async linkWorkflowStepAndNotifyStart(options: LinkWorkflowStepOptions): Promise<void> {
    const { database, triggerRunId, steps, stepRunId, executionId, intent } = options;
    const startedStep = await database.linkWorkflowStepRunExecution(stepRunId, executionId, intent);
    try {
      this.options.timeline?.recordStepStart(
        {
          organizationId: intent.organizationId,
          triggerRunId,
        },
        startedStep.stepId,
      );
    } catch (error) {
      this.report(error, "run.timeline.capture", { triggerRunId });
    }
    if (runHasStarted(steps)) return;
    const started = await database.findTriggerRunById(triggerRunId);
    if (started?.outcome === "accepted") await this.deliverWorkflowRunStarted(started);
  }

  /**
   * Fail the run when execution creation was denied by the meter. The denial is the same typed
   * `EntitlementDenied` every other boundary produces, so a metered failure stays distinct from
   * a crash on the run's failure reason. Returns true when it handled a denial.
   */
  private async failDeniedReservation(
    database: Database,
    run: AcceptedWorkflowRun,
    step: CompiledAgentStep,
    denied: MeterReservationDenied | undefined,
  ): Promise<boolean> {
    if (denied === undefined) return false;
    const error = new EntitlementDenied(
      "executions.monthly",
      "meter",
      denied.limit,
      denied.current,
    );
    // Store the machine-parseable denial, not the human message: the run UI decodes this back
    // into a typed payload rather than pattern-matching a sentence. See src/entitlements/denial.ts.
    const failureReason = encodeEntitlementDenialFailureReason(error.payload());
    const failed = await database.failWorkflowRun(run.id, "failed", failureReason, step.id);
    if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
    await database.deleteWorkflowWakeup(run.id);
    return true;
  }

  /**
   * The meter reservation to attach to the next execution creation. Entitlements is required
   * whenever a database is wired, so a null here is a composition bug, not a skipped meter.
   */
  private async reserveExecution(organizationId: string): Promise<MeterReservation> {
    const entitlements = this.options.entitlements;
    if (entitlements === null) {
      throw new Error("durable workflow engine requires entitlements when a database is wired");
    }
    return entitlements.meterReservation(organizationId, "executions.monthly");
  }

  private async handleExistingWorkflowExecution(
    execution: AgentExecutionRecord,
    stepRunId: string,
    recoverPreHandoffDispatch: boolean,
  ): Promise<void> {
    if (!recoverPreHandoffDispatch || !isRecoverablePreHandoffExecution(execution)) {
      await this.finishPersistedExecution(execution);
      return;
    }
    const persistedIntent = execution.launchIntent;
    if (persistedIntent === null) {
      throw new Error(`workflow execution missing persisted launch intent: ${execution.id}`);
    }
    await this.dispatchWorkflowExecution(persistedIntent, execution.id, stepRunId);
  }

  private async startScriptStep(
    prepared: PreparedWorkflowWakeup,
    step: CompiledScriptStep,
    wakeup: WorkflowWakeupRecord,
  ): Promise<"deferred" | undefined> {
    const launch = await this.scriptLaunch(prepared, step, prepared.next);
    if (launch === undefined) return undefined;
    return this.requireScriptRuntime().start(launch, wakeup);
  }

  private async startRequestStep(
    prepared: PreparedWorkflowWakeup,
    step: CompiledRequestStep | CompiledNotifyStep,
    wakeup: WorkflowWakeupRecord,
  ): Promise<"deferred" | undefined> {
    if (this.requests === undefined) {
      throw new Error("workflow engine invariant: request runtime is not configured");
    }
    return this.requests.start(
      {
        run: prepared.run,
        step,
        stepRun: prepared.next,
        context: prepared.context,
        runAlreadyStarted: runHasStarted(prepared.steps),
      },
      wakeup,
    );
  }

  /** A running script stays on the daemon its handle names; only a new one is placed. */
  private async scriptDaemonId(
    { run, trigger }: ScriptLaunchSource,
    stepRun: WorkflowStepRun,
    environment: DaemonChoiceTarget,
  ): Promise<{ daemonId: string; wanted: readonly string[] }> {
    const { daemons } = environment;
    const only = (daemonId: string) => ({ daemonId, wanted: [daemonId] });
    if (daemons === undefined) return only(environment.daemonId);
    const running = readScriptStepHandle(stepRun.output)?.daemon_id;
    if (running !== undefined) return only(running);
    const previousDaemonId = await this.previousDaemonId(run.id, trigger, daemons);
    const { daemonId } = chooseDaemon(environment, {
      dispatchable: this.options.dispatchableDaemonIds?.(),
      previousDaemonId,
    });
    if (daemonId === previousDaemonId) return only(daemonId);
    return { daemonId, wanted: daemons.map((daemon) => daemon.daemonId) };
  }

  /** The daemon and directory a script step runs in, or the run failed when they are unavailable. */
  private async scriptLaunch(
    prepared: ScriptLaunchSource,
    step: CompiledScriptStep,
    stepRun: WorkflowStepRun,
  ): Promise<ScriptStepLaunch | undefined> {
    const database = this.options.database;
    const { run, configuration, context, steps } = prepared;
    try {
      const environmentName = authorityString(
        renderExpressionTemplate(step.environment, context),
        "environment",
      );
      const environment = configuration.environments.find(
        (candidate) => candidate.name === environmentName,
      );
      if (
        environment === undefined ||
        environment.kind !== "daemon" ||
        environment.daemonId === undefined
      ) {
        throw new Error(`workflow environment ${environmentName} is unavailable`);
      }
      const placed = await this.scriptDaemonId(prepared, stepRun, environment);
      return {
        run,
        step,
        stepRun,
        ...placed,
        ...(environment.daemons === undefined ? {} : { chosenFromSeveral: true as const }),
        cwd: environment.cwd,
        ...(prepared.worktreeWorkspaceId === undefined
          ? {}
          : { workspaceId: prepared.worktreeWorkspaceId }),
        runAlreadyStarted: runHasStarted(steps),
      };
    } catch (error) {
      this.report(error, "workflow.script.environment", {
        triggerRunId: run.id,
        stepId: step.id,
      });
      const failed = await requireWorkflowDatabase(database).failWorkflowRun(
        run.id,
        "failed",
        error instanceof Error ? error.message : "workflow_environment_unavailable",
        step.id,
      );
      if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      return undefined;
    }
  }

  /** A script step still marked running that this process is not watching was left by a dead Hub. */
  private async recoverRunningScripts(
    prepared: ScriptLaunchSource,
    wakeup: WorkflowWakeupRecord,
  ): Promise<"deferred" | "handled" | undefined> {
    const { trigger } = prepared;
    for (const stepRun of prepared.steps) {
      const step = trigger.steps[stepRun.ordinal];
      if (stepRun.status !== "running" || step === undefined) continue;
      if (isRequestStep(step) || isNotifyStep(step) || isWaitStep(step)) {
        return this.recoverDaemonlessStep(prepared.run, step, stepRun, wakeup);
      }
      if (!isScriptStep(step)) continue;
      const launch = await this.scriptLaunch(prepared, step, stepRun);
      if (launch === undefined) return "handled";
      return (await this.requireScriptRuntime().recoverOrphan(launch, wakeup)) ?? "handled";
    }
    return undefined;
  }

  private async recoverDaemonlessStep(
    run: AcceptedWorkflowRun,
    step: CompiledRequestStep | CompiledNotifyStep | CompiledWaitStep,
    stepRun: WorkflowStepRun,
    wakeup: WorkflowWakeupRecord,
  ): Promise<"deferred" | "handled"> {
    if (isWaitStep(step)) return this.requireWaitRuntime().resume(step, run, stepRun, wakeup);
    return (await this.requests?.recoverOrphan(step, stepRun, wakeup)) ?? "handled";
  }

  /** A running script is watched by this process. The wakeup may hold a completion wake, so it is held back, not deleted. */
  private async prepareUnlessScriptActive(
    wakeup: WorkflowWakeupRecord,
  ): Promise<PreparedWorkflowWakeup | "deferred" | undefined> {
    const scripts = this.scripts;
    if (scripts?.isActive(wakeup.triggerRunId) === true) {
      await scripts.releaseForActiveWatcher(wakeup);
      return "deferred";
    }
    if (this.requests?.isActive(wakeup.triggerRunId) === true) {
      await this.requests.releaseForActiveRequest(wakeup);
      return "deferred";
    }
    return this.prepareWorkflowWakeup(wakeup);
  }

  private async prepareWorkflowWakeup(
    wakeup: WorkflowWakeupRecord,
  ): Promise<PreparedWorkflowWakeup | "deferred" | undefined> {
    const database = this.options.database;
    if (database === null) return undefined;
    const triggerRunId = wakeup.triggerRunId;
    const run = await database.findTriggerRunById(triggerRunId);
    if (run === undefined || run.status !== "running" || run.outcome !== "accepted") {
      await database.deleteWorkflowWakeup(triggerRunId);
      return undefined;
    }
    if (run.deadlineAt <= this.now()) {
      await this.recoverWorkflowDeadlines(this.now());
      await database.deleteWorkflowWakeup(triggerRunId);
      return undefined;
    }
    const { configuration, triggerName } = await this.configurationForRun(run);
    const trigger = configuration.triggers.find(
      (candidate) => candidate.name === run.configuredTriggerName,
    );
    if (trigger === undefined)
      throw new Error(`workflow trigger not found: ${run.configuredTriggerName}`);
    const steps = await database.listWorkflowStepRunsForTriggerRun(run.id);
    if (steps.length !== trigger.steps.length)
      throw new Error(`workflow steps missing for ${run.id}`);

    const recoveredTerminalRun = await this.reconcileTerminalStepExecutions(steps);
    if (recoveredTerminalRun !== undefined) {
      await this.notifyWorkflowRunTerminal(recoveredTerminalRun);
    }
    return this.prepareReconciledWakeup(database, wakeup, run, {
      configuration,
      triggerName,
      trigger,
    });
  }

  private async prepareReconciledWakeup(
    database: Database,
    wakeup: WorkflowWakeupRecord,
    run: AcceptedWorkflowRun,
    preparation: WorkflowPreparation,
  ): Promise<PreparedWorkflowWakeup | "deferred" | undefined> {
    const { configuration, triggerName, trigger } = preparation;
    const reconciledRun = await database.findTriggerRunById(run.id);
    if (reconciledRun === undefined || reconciledRun.status !== "running") {
      await database.deleteWorkflowWakeup(run.id);
      return undefined;
    }
    const steps = await database.listWorkflowStepRunsForTriggerRun(run.id);
    if (await this.failTerminalWorkflowStep(run.id, steps)) return undefined;
    const liveExecution = await this.findLiveExecution(steps);
    if (liveExecution !== undefined) {
      await database.deleteWorkflowWakeup(run.id);
      return undefined;
    }
    const context = await this.stepContext(database, reconciledRun, trigger, steps);
    const placed = (await this.worktrees?.placed(reconciledRun, configuration, trigger)) ?? {
      configuration,
    };
    const recovered = await this.recoverRunningScripts(
      { run: reconciledRun, ...placed, context, steps, trigger },
      wakeup,
    );
    if (recovered !== undefined) return recovered === "deferred" ? "deferred" : undefined;
    const pending = { run: reconciledRun, ...placed, triggerName, trigger, steps, context };
    const settled = await this.settleRepeats(database, pending);
    return settled === undefined ? undefined : this.selectPendingWorkflowStep(wakeup, settled);
  }

  /** What the run's expressions read, with the pass before for a trigger which repeats. */
  private async stepContext(
    database: Database,
    run: AcceptedWorkflowRun,
    trigger: CompiledProjectConfiguration["triggers"][number],
    steps: readonly WorkflowStepRun[],
  ): Promise<ExpressionContext> {
    const context = workflowContext(run, steps, trigger.values);
    if (!steps.some((step) => step.iteration > 1)) return context;
    return { ...context, previous: previousPass(steps, await database.repeats.history(run.id)) };
  }

  /**
   * Answers each `repeat.while` due before the next step, which may add a pass of pending steps.
   * Undefined when the run failed instead.
   */
  private async settleRepeats(
    database: Database,
    pending: PendingWorkflowStep,
  ): Promise<PendingWorkflowStep | undefined> {
    const { run, trigger, steps, context } = pending;
    const due = undecidedRepeat(trigger, steps);
    if (due === undefined) return pending;
    const step = trigger.steps[due.stepRun.ordinal];
    if (step === undefined) throw new Error(`compiled step missing for ${due.stepRun.stepId}`);
    let outcome: RepeatOutcome;
    try {
      outcome = await decideRepeat({ store: database.repeats, trigger, context, ...due });
    } catch (error) {
      if (!(error instanceof ExpressionEvaluationError)) throw error;
      await this.failStepCondition(database, run, step, error);
      return undefined;
    }
    if (outcome === "exhausted") {
      const reason = REPEAT_EXHAUSTED_REASON;
      const failed = await database.failWorkflowRun(run.id, "failed", reason, step.id);
      if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      return undefined;
    }
    const current = await database.listWorkflowStepRunsForTriggerRun(run.id);
    return this.settleRepeats(database, {
      ...pending,
      steps: current,
      context: await this.stepContext(database, run, trigger, current),
    });
  }

  private async selectPendingWorkflowStep(
    wakeup: WorkflowWakeupRecord,
    pending: PendingWorkflowStep,
  ): Promise<PreparedWorkflowWakeup | "deferred" | undefined> {
    const { run: reconciledRun, trigger, steps } = pending;
    const recoverPreHandoffDispatch = wakeup.leasedBeforeClaim;
    const next =
      (recoverPreHandoffDispatch ? await this.findRecoverablePreHandoffStep(steps) : undefined) ??
      steps.find((candidate) => candidate.status === "pending");
    if (next === undefined) {
      await this.finishWorkflowRunIfComplete(reconciledRun, steps, trigger);
      return undefined;
    }
    const step = trigger.steps[next.ordinal];
    if (step === undefined) throw new Error(`compiled step missing for ${next.stepId}`);
    if (next.status === "pending") {
      if (await this.deferForRetry(wakeup, step, next)) return "deferred";
      if (await this.deferForCost(wakeup, trigger)) return "deferred";
      if (await this.failOverRunCost(reconciledRun, trigger, step.id)) return undefined;
    }
    return {
      ...pending,
      next,
      step,
      recoverPreHandoffDispatch,
    };
  }

  /** Puts a later attempt off until its delay has passed. */
  private async deferForRetry(
    wakeup: WorkflowWakeupRecord,
    step: CompiledStep,
    next: WorkflowStepRun,
  ): Promise<boolean> {
    const database = this.options.database;
    const retry = "retry" in step ? step.retry : undefined;
    if (database === null || retry === undefined || next.attempt === 1) return false;
    const due = retryDueAt(retry, next, await database.repeats.history(next.triggerRunId));
    if (due === undefined || due <= this.now()) return false;
    const lease = wakeup.leaseExpiresAt;
    if (lease !== null) {
      await database.releaseWorkflowWakeup(next.triggerRunId, this.now(), lease, due);
    }
    return true;
  }

  /** Puts the next step off while `limits.run_cost_usd` cannot be checked yet. */
  private async deferForCost(
    wakeup: WorkflowWakeupRecord,
    trigger: CompiledProjectConfiguration["triggers"][number],
  ): Promise<boolean> {
    const database = this.options.database;
    const runId = wakeup.triggerRunId;
    if (database === null || (await this.limits?.awaitingCost(runId, trigger.limits)) !== true)
      return false;
    const lease = wakeup.leaseExpiresAt;
    if (lease !== null) {
      const at = new Date(this.now().getTime() + COST_REPORT_POLL_MS);
      await database.releaseWorkflowWakeup(runId, this.now(), lease, at);
    }
    return true;
  }

  /** `limits.run_cost_usd`: a run which spent it takes no further step. */
  private async failOverRunCost(
    run: AcceptedWorkflowRun,
    trigger: CompiledProjectConfiguration["triggers"][number],
    stepId: string,
  ): Promise<boolean> {
    const database = this.options.database;
    if (database === null || (await this.limits?.spentRunLimit(run.id, trigger.limits)) !== true)
      return false;
    const failed = await database.failWorkflowRun(run.id, "failed", RUN_COST_LIMIT_REASON, stepId);
    if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
    return true;
  }

  private async buildStepIntentOrFail(
    options: StepIntentOptions,
  ): Promise<{ intent: LaunchMachineIntent; wanted: readonly string[] } | undefined> {
    const { run, step } = options;
    const database = this.options.database;
    if (database === null) return undefined;
    try {
      const { daemonPlacement, wanted, ...placed } = await this.placeStep(options);
      const intent = buildStepIntent(options, placed);
      return {
        intent: daemonPlacement === undefined ? intent : { ...intent, daemonPlacement },
        wanted,
      };
    } catch (error) {
      if (!(error instanceof ExpressionEvaluationError)) throw error;
      this.report(error, "workflow.launch-expression.evaluate", {
        triggerRunId: run.id,
        stepId: step.id,
      });
      const failed = await database.failWorkflowRun(run.id, "failed", error.message, step.id);
      if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      return undefined;
    }
  }

  /**
   * The step's environment on the daemon it will run on. The stored launch intent names that one
   * daemon, so recovery, stop and timeline never see the list.
   */
  private async placeStep(options: StepIntentOptions) {
    const { configuration, step, context } = options;
    const resolved = resolveStepEnvironment(configuration, step, context);
    const { daemons, ...environment } = resolved.environment;
    if (daemons === undefined) {
      return { ...resolved, daemonPlacement: undefined, wanted: [environment.daemonId] };
    }
    const database = requireWorkflowDatabase(this.options.database);
    const { facts, chosen, wanted } = await this.chooseForStep(options, resolved.environment);
    const name =
      chosen.name ?? (await database.findDaemonById(chosen.daemonId))?.slug ?? chosen.daemonId;
    return {
      environmentName: resolved.environmentName,
      environment: { ...environment, daemon: name, daemonId: chosen.daemonId },
      daemonPlacement: placementOf(daemons, chosen.daemonId, facts),
      wanted,
    };
  }

  /** The chosen daemon, and every daemon the step could wait for instead. */
  private async chooseForStep(options: StepIntentOptions, target: DaemonChoiceTarget) {
    const { run, trigger } = options;
    const daemons = target.daemons ?? [];
    const listed = daemons.map(({ daemonId }) => daemonId);
    const full = await requireWorkflowDatabase(this.options.database).capacity.full(listed, {
      runId: run.id,
      stepRunId: options.stepRunId,
      agentKey: agentKeyOf(run.projectId, stepContinuationKey(options)),
    });
    const facts = {
      dispatchable: this.options.dispatchableDaemonIds?.(),
      sessionDaemonId: await this.conversationDaemonId(options),
      previousDaemonId: await this.previousDaemonId(run.id, trigger, daemons),
      full: full.map(({ daemonId }) => daemonId),
    };
    const chosen = chooseDaemon(target, facts);
    const staysPut =
      chosen.daemonId === facts.sessionDaemonId || chosen.daemonId === facts.previousDaemonId;
    return { facts, chosen, wanted: staysPut ? [chosen.daemonId] : listed };
  }

  /**
   * The daemon holding the conversation the step continues. A session whose agent the dispatch
   * replaces holds no conversation to stay beside.
   */
  private async conversationDaemonId(options: StepIntentOptions): Promise<string | undefined> {
    const database = requireWorkflowDatabase(this.options.database);
    const key = stepContinuationKey(options);
    if (key === undefined || key === null) return undefined;
    const session = await database.findAgentSessionByKey(options.run.projectId, key);
    if (session === undefined) return undefined;
    const replaced = finishedSessionRotates(await database.listAgentSessionExecutions(session.id));
    return replaced ? undefined : session.daemonId;
  }

  /** The listed daemon the latest earlier step of this run ran on, in any pass. */
  private async previousDaemonId(
    triggerRunId: string,
    trigger: CompiledProjectConfiguration["triggers"][number],
    daemons: readonly ListedDaemon[],
  ): Promise<string | undefined> {
    const database = requireWorkflowDatabase(this.options.database);
    // Earlier passes count too, so a repeated range stays on the machine it started on.
    const history = await database.repeats.history(triggerRunId);
    const ran = history
      .filter((row) => row.startedAt !== null)
      .toSorted((left, right) => Number(left.startedAt) - Number(right.startedAt));
    for (const stepRun of ran.toReversed()) {
      const daemonId = ranOnDaemonId(trigger.steps[stepRun.ordinal], stepRun);
      if (daemons.some((daemon) => daemon.daemonId === daemonId)) return daemonId;
    }
    return undefined;
  }

  private async materializeStepContextOrFail(
    run: AcceptedWorkflowRun,
    step: CompiledAgentStep,
    executionId: string,
  ): Promise<JsonValue | undefined> {
    if (!stepUsesTriggerContext(step)) return null;
    const provider = providerForTriggerContext(this.options.providers ?? [], run.triggerContext);
    if (provider?.materializeContext === undefined) {
      return this.failStepContext(run, step, TRIGGER_CONTEXT_MATERIALIZER_UNAVAILABLE_REASON);
    }
    try {
      return asTriggerContextValue(
        await provider.materializeContext({
          executionId,
          organizationId: run.organizationId,
          projectId: run.projectId,
          providerEventReceiptId: run.providerEventReceiptId,
          triggerContext: run.triggerContext,
        }),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : TRIGGER_CONTEXT_UNAVAILABLE_REASON;
      this.report(error, "workflow.context.materialize", {
        triggerRunId: run.id,
        stepId: step.id,
        executionId,
      });
      return this.failStepContext(run, step, reason);
    }
  }

  private async failStepContext(
    run: AcceptedWorkflowRun,
    step: CompiledAgentStep,
    reason: string,
  ): Promise<undefined> {
    const failed = await requireWorkflowDatabase(this.options.database).failWorkflowRun(
      run.id,
      "failed",
      reason,
      step.id,
    );
    if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
    return undefined;
  }

  private async buildMaterializedStepIntentOrFail(
    options: MaterializedStepIntentOptions,
  ): Promise<
    { executionId: string; intent: LaunchMachineIntent; wanted: readonly string[] } | undefined
  > {
    const { configuration, triggerName, trigger, step, run, context, stepRunId, deadlineAt } =
      options;
    const existing = await this.options.database?.findAgentExecutionByWorkflowStepRunId(stepRunId);
    if (existing?.launchIntent !== null && existing?.launchIntent !== undefined) {
      const { launchIntent: intent } = existing;
      return { executionId: existing.id, intent, wanted: [intent.environment.daemonId] };
    }
    const executionId = durableExecutionId({
      triggerRunId: run.id,
      configurationRevisionId: run.configurationRevisionId,
      triggerName,
      workflowStepRunId: stepRunId,
    });
    const materializedContext = await this.materializeStepContextOrFail(run, step, executionId);
    if (materializedContext === undefined) return undefined;
    const built = await this.buildStepIntentOrFail({
      configuration,
      triggerName,
      trigger,
      step,
      run,
      context: { ...context, context: materializedContext },
      stepRunId,
      deadlineAt,
      executionId,
    });
    if (built === undefined) return undefined;
    if (durableExecutionId(built.intent) !== executionId) {
      throw new Error("workflow execution identity changed during context materialization");
    }
    return { executionId, ...built };
  }

  private async failInvalidLaunchIntent(
    database: Database,
    run: AcceptedWorkflowRun,
    step: CompiledAgentStep,
    intent: LaunchMachineIntent,
  ): Promise<boolean> {
    try {
      this.options.validateLaunchMachineIntent?.(intent);
      return false;
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : "required output capability unavailable";
      this.report(error, "workflow.launch-intent.validate", {
        triggerRunId: run.id,
        stepId: step.id,
      });
      const failed = await database.failWorkflowRun(run.id, "failed", reason, step.id);
      if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      return true;
    }
  }

  private async finishWorkflowRunIfComplete(
    run: AcceptedWorkflowRun,
    steps: readonly WorkflowStepRun[],
    trigger: CompiledProjectConfiguration["triggers"][number],
  ): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    try {
      await database.updateTriggerRunValues(
        run.id,
        composeValues(trigger.values, workflowContext(run, steps, trigger.values)),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : "workflow_value_evaluation_failed";
      this.report(error, "workflow.final-values.evaluate", {
        triggerRunId: run.id,
      });
      const failed = await database.failWorkflowRun(run.id, "failed", reason);
      if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      return;
    }
    const succeeded = await database.succeedTriggerRun(run.id);
    if (succeeded?.transitioned !== true) return;
    await this.notifyWorkflowRunTerminal(succeeded.run);
    await this.settleReplyWithoutAgent(run, steps, trigger);
  }

  /** No agent ran, so no answer can still be captured: settle the reply now, not after recovery. */
  private async settleReplyWithoutAgent(
    run: AcceptedWorkflowRun,
    steps: readonly WorkflowStepRun[],
    trigger: CompiledProjectConfiguration["triggers"][number],
  ): Promise<void> {
    const database = this.options.database;
    if (database === null || trigger.replyMessage !== true) return;
    if (steps.some((step) => step.agentExecutionId !== null)) return;
    try {
      await database.runReplies.finish({
        organizationId: run.organizationId,
        runId: run.id,
        from: "pending",
        failure: "no_agent_step",
      });
    } catch (error) {
      this.report(error, "workflow.reply.no-agent-step", {
        triggerRunId: run.id,
      });
    }
  }

  private async recoverWorkflowDeadlines(now: Date): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    for (const recovery of await database.recoverWorkflowDeadlines(now)) {
      if (this.options.onWorkflowDeadlineExceeded !== undefined) {
        await this.options.onWorkflowDeadlineExceeded(recovery);
      }
      // The database ended the run's steps; a script's terminal on the host is still running.
      if (this.scripts !== undefined) {
        void this.runInBackground(
          this.scripts.cleanupEndedRun(recovery.triggerRunId),
          "workflow.script.deadline-cleanup",
        );
      }
      const run = await database.findTriggerRunById(recovery.triggerRunId);
      if (run?.outcome === "accepted" && run.status !== "running") {
        await this.notifyWorkflowRunTerminal(run);
      }
    }
  }

  private async notifyWorkflowRunTerminal(run: TriggerRunRecord): Promise<void> {
    if (run.outcome !== "accepted" || run.status === "running") return;
    this.kickTerminalNotificationRecovery();
    void this.runInBackground(
      this.worktrees?.release(run.id) ?? Promise.resolve(),
      "workflow.worktree.release",
    );
    try {
      await this.concurrency?.released(run);
    } catch (error) {
      this.report(error, "workflow.concurrency.release", {
        triggerRunId: run.id,
      });
    }
  }

  /** `limits.consecutive_failures`, checked as each run ends rather than at the next event. */
  private async pauseAfter(run: AcceptedTriggerRunRecord): Promise<void> {
    if (this.limits === undefined) return;
    if (run.status !== "failed" && run.status !== "timed_out") return;
    try {
      const revision = await this.options.database?.findProjectConfigurationRevision(
        run.projectId,
        run.configurationRevisionId,
      );
      const limits = storedLimits(revision?.normalizedConfiguration, run.configuredTriggerName);
      await this.limits.settled(run, limits);
    } catch (error) {
      this.report(error, "workflow.limits.pause", { triggerRunId: run.id });
    }
  }

  private async deliverWorkflowRunAccepted(run: AcceptedTriggerRunRecord): Promise<void> {
    const callback = this.options.onWorkflowRunAccepted;
    if (callback !== undefined) await this.deliverRunReaction(run.id, "accepted", callback);
  }

  private async deliverWorkflowRunStarted(run: AcceptedTriggerRunRecord): Promise<void> {
    try {
      this.options.timeline?.recordRunStart({
        organizationId: run.organizationId,
        triggerRunId: run.id,
      });
    } catch (error) {
      this.report(error, "run.timeline.capture", { triggerRunId: run.id });
    }
    const callback = this.options.onWorkflowRunStarted;
    if (callback !== undefined) await this.deliverRunReaction(run.id, "started", callback);
  }

  /**
   * The worker can start a step while the run's acceptance is still being announced, so updates for
   * one run are queued and each reads the run as the one before it left it.
   */
  private async deliverRunReaction(
    triggerRunId: string,
    phase: "accepted" | "started",
    callback: (run: AcceptedTriggerRunRecord) => Promise<JsonValue | null | void>,
  ): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    await this.reactions.run(triggerRunId, async () => {
      try {
        const run = await database.findTriggerRunById(triggerRunId);
        if (run?.outcome !== "accepted" || run.status !== "running") return;
        // A run that already started must not be announced as merely accepted.
        if (phase === "accepted" && run.reactionState !== null) return;
        const result = await callback(run);
        await database.setWorkflowRunReactionState(
          run.id,
          result === undefined ? run.reactionState : result,
        );
      } catch (error: unknown) {
        this.report(error, `workflow.reaction.${phase}`, { triggerRunId });
      }
    });
  }

  private kickTerminalNotificationRecovery(): void {
    if (this.options.database === null || this.stopped) return;
    this.terminalNotificationRecoveryRequested = true;
    if (this.terminalNotificationProcessing !== undefined) return;
    this.terminalNotificationProcessing = this.recoverRequestedWorkflowRunTerminalNotifications()
      .catch((error: unknown) => {
        this.report(error, "workflow.notification.terminal.recover");
      })
      .finally(() => {
        this.terminalNotificationProcessing = undefined;
        if (this.terminalNotificationRecoveryRequested) {
          this.kickTerminalNotificationRecovery();
        }
      });
  }

  private async recoverRequestedWorkflowRunTerminalNotifications(): Promise<void> {
    do {
      this.terminalNotificationRecoveryRequested = false;
      await this.recoverPendingWorkflowRunTerminalNotifications();
    } while (this.terminalNotificationRecoveryRequested && !this.stopped);
  }

  private async recoverPendingWorkflowRunTerminalNotifications(): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    const abandonedRunIds: string[] = [];
    while (!this.stopped) {
      const claimedAt = this.now();
      const run = await database.claimPendingWorkflowRunTerminalNotification(
        claimedAt,
        Math.min(this.leaseMs, this.terminalNotificationHoldMs),
        abandonedRunIds,
      );
      if (run === undefined) return;
      if (!(await this.processClaimedTerminalNotification(database, run, claimedAt))) {
        abandonedRunIds.push(run.id);
      }
    }
  }

  private async processClaimedTerminalNotification(
    database: Database,
    run: ClaimedTerminalNotification,
    claimedAt: Date,
  ): Promise<boolean> {
    if (run.terminalNotificationAttempts > MAX_TERMINAL_NOTIFICATION_ATTEMPTS) {
      await this.settleFailedTerminalNotification(
        database,
        run,
        new UpstreamFailure("Terminal notification retry budget exhausted", "timeout"),
      );
      return true;
    }
    const lease = new TerminalNotificationLease({
      now: this.now,
      leaseMs: this.leaseMs,
      deadline: claimedAt.getTime() + this.terminalNotificationHoldMs,
      renew: (now, leaseMs) =>
        database.renewWorkflowRunTerminalNotification(
          run.id,
          run.terminalNotificationGeneration,
          now,
          leaseMs,
        ),
      report: (error, operation) => this.report(error, operation, { triggerRunId: run.id }),
    });
    this.terminalNotificationLease = lease;
    if (!this.stopped) lease.start();
    const work = this.reconcileAndDeliver(database, run, lease);
    try {
      const settled = await settlesWithin(work, this.terminalNotificationHoldMs);
      if (!settled) this.abandonTerminalNotification(run, claimedAt, work);
      return settled;
    } finally {
      lease.stop();
      this.terminalNotificationLease = undefined;
    }
  }

  private async reconcileAndDeliver(
    database: Database,
    run: ClaimedTerminalNotification,
    lease: TerminalNotificationLease,
  ): Promise<void> {
    // Here because agent steps end runs without the engine, which only hears of it this way.
    await this.pauseAfter(run);
    await this.options.timelineReconciler?.reconcileBeforeTerminal(run.organizationId, run.id);
    await this.deliverClaimedTerminalNotification(database, run, lease);
  }

  // Provider hooks take no abort signal, so a hung one is left running. A late result is still
  // written under the claim's generation, which a re-claim has already moved on.
  private abandonTerminalNotification(
    run: ClaimedTerminalNotification,
    claimedAt: Date,
    work: Promise<void>,
  ): void {
    const tracked = work
      .catch((error: unknown) =>
        this.report(error, "workflow.notification.terminal.abandoned", {
          triggerRunId: run.id,
        }),
      )
      .finally(() => this.abandonedTerminalNotifications.delete(tracked));
    this.abandonedTerminalNotifications.add(tracked);
    const abandonedPending = this.abandonedTerminalNotifications.size;
    this.report(
      new Error("Terminal notification handler exceeded its time bound and was abandoned"),
      "workflow.notification.terminal.timeout",
      {
        triggerRunId: run.id,
        provider: providerNameOf(run.triggerContext),
        elapsedMs: this.now().getTime() - claimedAt.getTime(),
        abandonedPending,
      },
    );
    if (abandonedPending >= ABANDONED_TERMINAL_WARN_AT) {
      this.logger.warn(
        {
          operation: "workflow.notification.terminal.abandoned_backlog",
          abandonedPending,
        },
        "Abandoned terminal notification handlers are still running",
      );
    }
  }

  private async deliverClaimedTerminalNotification(
    database: Database,
    run: ClaimedTerminalNotification,
    lease: TerminalNotificationLease,
  ): Promise<void> {
    const generation = run.terminalNotificationGeneration;
    try {
      let reactionState: JsonValue | void;
      let current = run;
      try {
        current = await this.afterAnnouncements(database, run);
        const owns = await database.ownsWorkflowRunTerminalNotification(run.id, generation);
        if (!owns || lease.lost) return;
        reactionState = await this.options.onWorkflowRunTerminal?.(current);
      } finally {
        lease.stop();
      }
      const pendingRenewal = lease.pendingRenewal;
      if (pendingRenewal !== undefined) await pendingRenewal;
      if (lease.lost) return;
      await database.markWorkflowRunTerminalNotificationDelivered(
        run.id,
        generation,
        this.now(),
        reactionState === undefined ? terminalReactionState(current) : reactionState,
      );
    } catch (error) {
      await lease.pendingRenewal;
      if (!lease.lost) await this.settleFailedTerminalNotification(database, run, error);
    }
  }

  /** Cleanup waits for an announcement still in flight, then removes what it added. */
  private async afterAnnouncements(
    database: Database,
    run: ClaimedTerminalNotification,
  ): Promise<ClaimedTerminalNotification> {
    await this.reactions.settled(run.id);
    const latest = await database.findTriggerRunById(run.id);
    return latest?.outcome === "accepted" ? { ...run, reactionState: latest.reactionState } : run;
  }

  private async settleFailedTerminalNotification(
    database: Database,
    run: ClaimedTerminalNotification,
    error: unknown,
  ): Promise<void> {
    const {
      id,
      terminalNotificationAttempts: attempts,
      terminalNotificationGeneration: generation,
    } = run;
    const now = this.now();
    const next = nextTerminalNotificationAttempt(error, attempts, now);
    try {
      const settled = next.abandon
        ? await database.abandonWorkflowRunTerminalNotification(id, generation, now)
        : await database.retryWorkflowRunTerminalNotification(id, generation, next.retryAt);
      if (!settled) return;

      const context = {
        operation: next.abandon
          ? "workflow.notification.terminal.abandon"
          : "workflow.notification.terminal.deliver",
        component: "workflows",
        attempts,
        ...(next.abandon ? {} : { retryAt: next.retryAt.toISOString() }),
      };
      reportFailure(
        new UpstreamFailure("Terminal notification delivery failed", classifyFailure(error), {
          cause: error,
        }),
        context,
        { logger: this.logger, diagnostic: { triggerRunId: id } },
      );
    } catch (settleError) {
      this.report(settleError, "workflow.notification.terminal.settle", {
        triggerRunId: id,
      });
    }
  }

  private async finishPersistedExecution(
    execution: Pick<AgentExecutionRecord, "id" | "status" | "result">,
  ): Promise<void> {
    if (execution.status !== "succeeded" && execution.status !== "failed") return;
    const database = this.options.database;
    if (database === null) return;
    await database.completeWorkflowStep(
      execution.id,
      execution.status,
      execution.result,
      execution.status === "failed" ? readFailureReason(execution.result) : undefined,
    );
  }

  private report(error: unknown, operation: string, diagnostic?: Record<string, unknown>): void {
    reportFailure(
      error,
      { operation, component: "workflows" },
      {
        logger: this.logger,
        ...(diagnostic === undefined ? {} : { diagnostic }),
      },
    );
  }

  private async findLiveExecution(
    steps: readonly { status: string; agentExecutionId: string | null }[],
  ): Promise<AgentExecutionRecord | undefined> {
    const database = this.options.database;
    if (database === null) return undefined;
    for (const step of steps) {
      if (step.status !== "running" || step.agentExecutionId === null) continue;
      const execution = await database.findAgentExecutionById(step.agentExecutionId);
      if (
        execution !== undefined &&
        (execution.status === "spawning" || execution.status === "running")
      ) {
        if (isRecoverablePreHandoffExecution(execution)) continue;
        return execution;
      }
    }
    return undefined;
  }

  private async findRecoverablePreHandoffStep(
    steps: readonly WorkflowStepRun[],
  ): Promise<WorkflowStepRun | undefined> {
    const database = this.options.database;
    if (database === null) return undefined;
    for (const step of steps) {
      if (step.status !== "running" || step.agentExecutionId === null) continue;
      const execution = await database.findAgentExecutionById(step.agentExecutionId);
      if (execution !== undefined && isRecoverablePreHandoffExecution(execution)) return step;
    }
    return undefined;
  }

  private async reconcileTerminalStepExecutions(
    steps: readonly { status: string; agentExecutionId: string | null }[],
  ): Promise<TriggerRunRecord | undefined> {
    const database = this.options.database;
    if (database === null) return undefined;
    for (const step of steps) {
      if (step.status !== "running" || step.agentExecutionId === null) continue;
      const execution = await database.findAgentExecutionById(step.agentExecutionId);
      if (!isCompletedExecution(execution)) continue;
      const completed = await database.completeWorkflowStep(
        execution.id,
        execution.status === "succeeded" ? "succeeded" : "failed",
        execution.result,
        readFailureReason(execution.result),
      );
      if (completed !== undefined && completed.run.status !== "running") return completed.run;
    }
    return undefined;
  }

  private async failTerminalWorkflowStep(
    triggerRunId: string,
    steps: readonly WorkflowStepRun[],
  ): Promise<boolean> {
    const database = this.options.database;
    if (database === null) return false;
    const terminalFailure = steps.find(
      (candidate) => candidate.status === "failed" || candidate.status === "timed_out",
    );
    if (terminalFailure === undefined) return false;
    const status = terminalFailure.status === "timed_out" ? "timed_out" : "failed";
    const failed = await database.failWorkflowRun(
      triggerRunId,
      status,
      terminalFailure.failureReason ?? `workflow_step_${status}`,
      terminalFailure.stepId,
    );
    if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
    return true;
  }

  private async configurationForRun(run: AcceptedWorkflowRun): Promise<{
    configuration: CompiledProjectConfiguration;
    triggerName: string;
  }> {
    const database = this.options.database;
    if (database === null) throw new DatabaseUnavailableError();
    const revision = await database.findProjectConfigurationRevision(
      run.projectId,
      run.configurationRevisionId,
    );
    if (revision === undefined)
      throw new Error(`workflow configuration revision not found: ${run.configurationRevisionId}`);
    return {
      configuration: asProjectConfiguration(
        parseCompiledHubConfig(revision.normalizedConfiguration),
      ),
      triggerName: triggerDocumentName(revision) ?? run.configuredTriggerName,
    };
  }

  private async dispatch(intent: LaunchMachineIntent): Promise<unknown> {
    if (this.options.dispatchLaunchMachineIntent !== undefined)
      return this.options.dispatchLaunchMachineIntent(intent);
    throw new Error("no durable workflow dispatch handler registered");
  }

  private async executionFromResult(
    result: unknown,
    intent: LaunchMachineIntent,
    stepRunId: string,
  ): Promise<Pick<AgentExecutionRecord, "id" | "status" | "result">> {
    const candidate = readDispatchExecution(result);
    if (candidate !== undefined) return candidate;
    const database = this.options.database;
    const existing =
      database === null
        ? undefined
        : await database.findAgentExecutionByWorkflowStepRunId(stepRunId);
    if (existing !== undefined) return existing;
    throw new Error(`durable dispatch returned no execution: ${durableExecutionId(intent)}`);
  }
}

function isCompletedExecution(
  execution: AgentExecutionRecord | undefined,
): execution is AgentExecutionRecord & { status: "succeeded" | "failed" } {
  if (execution === undefined) return false;
  return execution.status === "succeeded" || execution.status === "failed";
}

function requireWorkflowDatabase(database: Database | null): Database {
  if (database === null) {
    throw new Error("workflow engine invariant: database is not configured");
  }
  return database;
}

function buildStepIntent(
  options: StepIntentOptions,
  { environmentName, environment }: ReturnType<typeof resolveStepEnvironment>,
): LaunchMachineIntent {
  const { step, context, stepRunId, deadlineAt } = options;
  const agent = materializeAgent(step.agent, context);
  return {
    ...buildAgentLaunchIntent(options, environmentName, environment, agent),
    ...buildStepContinuation(options, environment, agent),
    workflowStepRunId: stepRunId,
    ...(step.output === undefined ? {} : { outputSchema: step.output.schema }),
    deadlineAt,
  };
}

function resolveStepEnvironment(
  configuration: CompiledProjectConfiguration,
  step: CompiledAgentStep,
  context: ExpressionContext,
) {
  const environmentName = authorityString(
    renderExpressionTemplate(step.environment, context),
    "environment",
  );
  const environment = configuration.environments.find(
    (candidate) => candidate.name === environmentName,
  );
  if (
    environment === undefined ||
    environment.kind !== "daemon" ||
    environment.daemonId === undefined
  ) {
    throw new Error(`workflow environment ${environmentName} is unavailable`);
  }
  return { environmentName, environment };
}

type StepEnvironment = ReturnType<typeof resolveStepEnvironment>["environment"];
type StepAgent = ReturnType<typeof materializeAgent>;

/** What the step's agent is given beyond its prompt. */
function stepGrants({ env, github, tools, mcpServers }: StepIntentOptions["step"]) {
  return {
    ...(env === undefined ? {} : { env }),
    ...(github === undefined ? {} : { github }),
    ...(tools === undefined ? {} : { tools }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
  };
}

function buildAgentLaunchIntent(
  options: StepIntentOptions,
  environmentName: string,
  environment: StepEnvironment,
  agent: StepAgent,
) {
  const { run, triggerName, step, executionId, context, trigger } = options;
  return buildLaunchMachineIntent({
    organizationId: run.organizationId,
    projectId: run.projectId,
    triggerRunId: run.id,
    triggerName,
    environmentName,
    environment: {
      kind: "daemon",
      daemonId: environment.daemonId,
      authoredSlug: environment.daemon,
      cwd: environment.cwd,
      ...(environment.worktree === undefined
        ? {}
        : {
            worktree: materializeExecutionWorktree(environment.worktree, executionId),
          }),
    },
    ...stepGrants(step),
    ...(step.title === undefined
      ? {}
      : { title: renderExecutionTemplate(step.title, executionId) }),
    prompt: step.prompt
      .map((block) =>
        renderExpressionTemplate(block.kind === "text" ? block.value : block.content, context),
      )
      .join("\n"),
    agent,
    allowOutputs: step.allowOutputs,
    timeoutMs: step.maxRuntimeMs,
    idleTimeoutMs: step.idleTimeoutMs,
    ...(step.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: step.startupTimeoutMs }),
    autoArchive: step.autoArchive,
    background: step.background,
    ...(step.completeOnTurnEnd === true ? { completeOnTurnEnd: true } : {}),
    ...(capturesReply(trigger, step) ? { replyMessage: true } : {}),
    ...(isReplyCaptureCandidate(trigger, step) ? { replyCaptureCandidate: true } : {}),
    triggerContext: run.triggerContext,
    outputContext: run.outputContext,
    configurationRevisionId: run.configurationRevisionId,
  });
}

function buildStepContinuation(
  options: StepIntentOptions,
  environment: StepEnvironment,
  agent: StepAgent,
) {
  const { step } = options;
  const key = stepContinuationKey(options);
  return key === undefined
    ? {}
    : {
        continuation: {
          key,
          compatibility: {
            agent,
            target: environment,
            // Preserve existing visible-session fingerprints when using the default.
            ...(step.background ? { background: true } : {}),
            env: step.env ?? {},
            github: step.github ?? null,
            ...(step.mcpServers === undefined ? {} : { mcpServers: step.mcpServers }),
          },
        },
      };
}

function placementOf(
  daemons: readonly ListedDaemon[],
  chosenId: string,
  { dispatchable, full }: { dispatchable?: readonly string[] | undefined; full: readonly string[] },
): NonNullable<LaunchMachineIntent["daemonPlacement"]> {
  const position = daemons.findIndex(({ daemonId }) => daemonId === chosenId);
  const unavailable = daemons
    .slice(0, Math.max(position, 0))
    .filter(
      ({ daemonId }) => dispatchable?.includes(daemonId) === false || full.includes(daemonId),
    );
  return {
    listed: daemons.map(({ name }) => name),
    unavailable: unavailable.map(({ name }) => name),
  };
}

function roomClaim(
  run: AcceptedWorkflowRun,
  stepRunId: string,
  intent: LaunchMachineIntent,
  wanted: readonly string[],
): RoomClaim {
  return {
    daemonId: intent.environment.daemonId,
    wanted,
    runId: run.id,
    stepRunId,
    agentKey: agentKeyOf(run.projectId, intent.continuation?.key),
  };
}

/** Undefined when the step does not continue anything; null when it starts a new agent. */
function stepContinuationKey({ step, run, context }: StepIntentOptions) {
  return step.continuation === undefined
    ? undefined
    : continuationKey(step.continuation, run.conversation, (value) =>
        renderExpressionTemplate(value, context),
      );
}

/** Where a step ran: an agent step's intent says, and a script step's output when it was chosen. */
function ranOnDaemonId(
  step: CompiledProjectConfiguration["triggers"][number]["steps"][number] | undefined,
  stepRun: WorkflowStepRun,
): string | undefined {
  if (step === undefined || isRequestStep(step) || isNotifyStep(step)) return undefined;
  if (!isScriptStep(step)) return stepRun.dispatchIntent?.environment.daemonId;
  // Only a script's own output is read: it is Hub's record, unlike what an agent or a server said.
  return (
    readScriptStepHandle(stepRun.output)?.daemon_id ??
    readScriptStepResult(stepRun.output)?.daemon_id
  );
}

function materializeAgent(selection: CompiledAgentStep["agent"], context: ExpressionContext) {
  const agent =
    "selector" in selection
      ? selection.choices[
          authorityString(renderExpressionTemplate(selection.selector, context), "agent")
        ]
      : selection;
  if (agent === undefined) throw new Error("workflow named agent is unavailable");
  return {
    ...agent,
    ...(agent.options === undefined ? {} : { options: structuredClone(agent.options) }),
  };
}

/** What a concurrency group can read as an event arrives: the event and its inputs. */
function arrivalContext(
  { invocation }: AcceptedTriggerProviderMatch,
  values: Readonly<Record<string, Expression>>,
): ExpressionContext {
  return {
    prompt: invocation.prompt,
    context: null,
    inputs: inputContext(invocation.inputs),
    steps: {},
    values,
  };
}

function workflowContext(
  run: Extract<Awaited<ReturnType<Database["findTriggerRunById"]>>, { outcome: "accepted" }>,
  steps: readonly { stepId: string; status: string; output: unknown }[],
  values: Readonly<Record<string, Expression>>,
): ExpressionContext {
  return {
    prompt: run.prompt,
    context: null,
    inputs: inputContext(run.inputs),
    steps: Object.fromEntries(
      steps.map((step) => [step.stepId, { status: step.status, output: step.output }]),
    ),
    values,
  };
}

function stepUsesTriggerContext(step: CompiledAgentStep): boolean {
  return step.prompt.some((block) =>
    expressionPathsInTemplate(block.kind === "text" ? block.value : block.content).some(
      (path) => path.namespace === "paseo" && path.path === "context",
    ),
  );
}

function providerNameOf(triggerContext: unknown): string | undefined {
  if (typeof triggerContext !== "object" || triggerContext === null) return undefined;
  if (!("provider" in triggerContext) || typeof triggerContext.provider !== "string") {
    return undefined;
  }
  return triggerContext.provider;
}

function providerForTriggerContext(
  providers: readonly TriggerProvider[],
  triggerContext: unknown,
): TriggerProvider | undefined {
  const name = providerNameOf(triggerContext);
  return name === undefined ? undefined : providers.find((provider) => provider.name === name);
}

function composeValues(
  values: Readonly<Record<string, Expression>>,
  context: ExpressionContext,
): Readonly<Record<string, JsonValue>> {
  return Object.fromEntries(
    Object.entries(values).map(([name, expression]) => [
      name,
      evaluateExpression(expression, context),
    ]),
  );
}

function composeValuesIfAvailable(
  values: Readonly<Record<string, Expression>>,
  context: ExpressionContext,
): Readonly<Record<string, JsonValue>> | undefined {
  try {
    return composeValues(values, context);
  } catch (error) {
    if (error instanceof ExpressionEvaluationError) return undefined;
    throw error;
  }
}

function isRecoverablePreHandoffExecution(execution: AgentExecutionRecord): boolean {
  return (
    execution.status === "spawning" &&
    execution.launchIntent !== null &&
    execution.machineId === null &&
    execution.daemonId === null &&
    execution.daemonAgentId === null
  );
}

function authorityString(value: string, field: string): string {
  if (value.length === 0) throw new Error(`${field} resolved to an empty authority`);
  return value;
}

function materializeExecutionWorktree(worktree: WorktreeTarget, executionId: string) {
  if (worktree.mode !== "branch-off") return worktree;
  return {
    ...worktree,
    newBranch: renderExecutionTemplate(worktree.newBranch, executionId),
  };
}

function inputContext(value: unknown): Readonly<Record<string, JsonPrimitive>> {
  if (!isRecord(value)) return {};
  const inputs: Record<string, JsonPrimitive> = {};
  for (const [name, input] of Object.entries(value)) {
    if (
      input === null ||
      typeof input === "string" ||
      typeof input === "boolean" ||
      (typeof input === "number" && Number.isFinite(input))
    ) {
      inputs[name] = input;
    }
  }
  return inputs;
}

function activatedDaemon({ name, daemonId }: { name: string; daemonId?: string | undefined }) {
  if (daemonId === undefined) throw new Error(`daemon ${name} is not activated`);
  return { name, daemonId };
}

function asProjectConfiguration(
  configuration: Awaited<ReturnType<typeof parseCompiledHubConfig>>,
): CompiledProjectConfiguration {
  const environments: CompiledProjectConfiguration["environments"] = configuration.environments.map(
    (environment) => {
      if (environment.kind !== "daemon") return environment;
      if (environment.daemonId === undefined)
        throw new Error(`daemon environment ${environment.name} is not activated`);
      return {
        name: environment.name,
        kind: "daemon",
        daemon: environment.daemon,
        daemonId: environment.daemonId,
        ...(environment.daemons === undefined
          ? {}
          : { daemons: environment.daemons.map(activatedDaemon) }),
        cwd: environment.cwd,
        ...(environment.worktree === undefined ? {} : { worktree: environment.worktree }),
      };
    },
  );
  return { environments, triggers: configuration.triggers };
}

function truthy(value: unknown): boolean {
  return value !== false && value !== null && value !== undefined && value !== 0 && value !== "";
}

function terminalReactionState(run: TriggerRunRecord): JsonValue | null {
  if (run.outcome === "accepted") return run.reactionState;
  return null;
}

async function collectProviderMatches(
  providers: readonly TriggerProvider[],
  trigger: ExternalTrigger,
  receiptMarked: () => Promise<boolean>,
): Promise<{
  matches: readonly TriggerProviderMatch[];
  dropReason: ProviderEventDropReasonCode;
} | null> {
  if (!isTriggerEventName(trigger.source))
    return { matches: [], dropReason: "no_trigger_for_source" };
  const matchingProviders = providers.filter((provider) =>
    provider.eventNames.some((name) => name === trigger.source),
  );
  if (matchingProviders.length > 0 && (await receiptMarked())) return null;
  const results = await Promise.all(matchingProviders.map((provider) => provider.match(trigger)));
  const matches = results.flatMap((result) => (typeof result === "string" ? [] : result));
  const reasons = results.filter(
    (result): result is ProviderEventDropReasonCode => typeof result === "string",
  );
  return {
    matches,
    dropReason:
      reasons.find((reason) => reason === "configuration_unavailable") ??
      reasons.find((reason) => reason === "trigger_filters_rejected") ??
      "no_trigger_for_source",
  };
}

function readDispatchExecution(
  result: unknown,
): Pick<AgentExecutionRecord, "id" | "status" | "result"> | undefined {
  if (!isRecord(result)) return undefined;
  const direct = readExecutionCandidate(result["execution"]);
  if (direct !== undefined) return direct;
  const executions = result["executions"];
  if (!Array.isArray(executions)) return undefined;
  return readExecutionCandidate(executions[0]);
}

function readExecutionCandidate(
  value: unknown,
): Pick<AgentExecutionRecord, "id" | "status" | "result"> | undefined {
  if (!isRecord(value) || typeof value["id"] !== "string") return undefined;
  return {
    id: value["id"],
    status: readExecutionStatus(value["status"]),
    result: value["result"],
  };
}

function readExecutionStatus(value: unknown): AgentExecutionStatus {
  return value === "running" || value === "succeeded" || value === "failed" ? value : "spawning";
}

function readFailureReason(result: unknown): string | undefined {
  return isRecord(result) && typeof result["reason"] === "string" ? result["reason"] : undefined;
}

function isTriggerEventName(value: string): value is TriggerEventName {
  return /^[^.]+\.[^.]+$/u.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function createDurableWorkflowHandler(options: DurableWorkflowEngineOptions): {
  handler: TriggerHandler;
  engine: DurableWorkflowEngine;
} {
  const engine = new DurableWorkflowEngine(options);
  return { handler: (trigger) => engine.enqueue(trigger), engine };
}
