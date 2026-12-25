import { randomUUID } from "node:crypto";
import { MAX_APPROVAL_MESSAGE_LENGTH, type CompiledWaitStep } from "../config/compiler.js";
import type {
  AcceptedTriggerRunRecord,
  Database,
  TriggerRunRecord,
  WorkflowStepRunRecord,
  WorkflowWakeupRecord,
} from "../db/types.js";
import type { RunTimeline } from "../run-timeline/index.js";
import { renderExpressionTemplate, type ExpressionContext } from "./expression.js";
import type { SendRequest } from "./http-request.js";
import type { RequestCredentials } from "./request-credentials.js";
import {
  FIRST_READ_MS,
  GitHubChecksReader,
  waitingChecks,
  type ChecksRead,
} from "./wait-github-checks.js";
import {
  APPROVAL_REJECTED_REASON,
  readApprovalAnswer,
  readWaitingStep,
  type ApprovalDecision,
  type WaitingStep,
} from "./wait-output.js";

/** The soonest an overdue approval is looked at again, while deadline recovery ends it. */
const RECHECK_MS = 1_000;

export interface WaitStepRuntimeOptions {
  database: Database;
  /** Sends the reads of a CI wait. */
  send: SendRequest;
  credentials: RequestCredentials | undefined;
  now: () => Date;
  report: (error: unknown, operation: string, diagnostic?: Record<string, unknown>) => void;
  failRun: (triggerRunId: string, reason: string, stepId: string) => Promise<void>;
  notifyStarted: (triggerRunId: string) => Promise<void>;
  timeline?: RunTimeline | undefined;
}

export interface WaitStepLaunch {
  run: AcceptedTriggerRunRecord;
  step: CompiledWaitStep;
  stepRun: WorkflowStepRunRecord;
  context: ExpressionContext;
  /** Another step of this run has already started, so the source has been told. */
  runAlreadyStarted: boolean;
}

export interface WaitDecisionRequest {
  organizationId: string;
  runId: string;
  /** The step's authored id. */
  stepId: string;
  decision: ApprovalDecision;
  /** The person or API key, as later steps and the run page name it. */
  decidedBy: string;
  mayDecide: (run: TriggerRunRecord) => boolean;
}

export type WaitDecisionResult =
  | { status: "succeeded" | "failed" }
  | { status: "run_not_found" | "forbidden" | "step_not_waiting" };

/**
 * Holds wait steps. A waiting step is a running step with no agent execution, and everything about
 * it is in its row, so a restarted Hub carries on where the last one stopped. An approval is ended
 * by a decision or by the step's deadline; a delay by the first wakeup after it has passed; a CI
 * wait by the read that finds CI finished.
 */
export class WaitStepRuntime {
  private readonly checks: GitHubChecksReader;

  constructor(private readonly options: WaitStepRuntimeOptions) {
    this.checks = new GitHubChecksReader(options);
  }

  /** Resolves once no CI read is in flight. */
  settled(): Promise<void> {
    return this.checks.settled();
  }

  stopRun(triggerRunId: string): Promise<void> {
    return this.checks.stopRun(triggerRunId);
  }

  stop(): Promise<void> {
    return this.checks.stop();
  }

  async start(
    launch: WaitStepLaunch,
    wakeup: WorkflowWakeupRecord,
  ): Promise<"deferred" | undefined> {
    const { run, step, stepRun } = launch;
    const { database } = this.options;
    const startedAt = this.options.now();
    let waiting: WaitingStep;
    try {
      waiting = waitingState(step, launch.context, startedAt);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "workflow_value_evaluation_failed";
      await this.options.failRun(run.id, reason, step.id);
      return undefined;
    }
    // A delay never times out on its own; only the whole run's deadline cuts it short.
    const deadlineAt =
      waiting.wait === "delay"
        ? run.deadlineAt
        : new Date(Math.min(run.deadlineAt.getTime(), startedAt.getTime() + step.maxRuntimeMs));
    const started = await database.startWorkflowScriptStep({
      stepRunId: stepRun.id,
      startedAt,
      deadlineAt,
      output: waiting,
    });
    if (started?.started !== true) {
      await database.deleteWorkflowWakeup(run.id, wakeup.leaseExpiresAt);
      return undefined;
    }
    try {
      this.options.timeline?.recordStepStart(
        { organizationId: run.organizationId, triggerRunId: run.id },
        started.stepRun.stepId,
      );
    } catch (error) {
      this.options.report(error, "run.timeline.capture", {
        triggerRunId: run.id,
      });
    }
    if (!launch.runAlreadyStarted) await this.options.notifyStarted(run.id);
    await this.holdUntil(wakeup, firstWake(waiting, startedAt, deadlineAt));
    return "deferred";
  }

  /**
   * The wakeup of a waiting step fired: end a delay that has passed, read CI, or hold again.
   */
  async resume(
    step: CompiledWaitStep,
    run: AcceptedTriggerRunRecord,
    stepRun: WorkflowStepRunRecord,
    wakeup: WorkflowWakeupRecord,
  ): Promise<"deferred" | "handled"> {
    const waiting = readWaitingStep(stepRun.output);
    if (waiting?.wait === "delay" && this.options.now() >= new Date(waiting.until)) {
      await this.options.database.updateWorkflowScriptStep(stepRun.id, {
        status: "succeeded",
        output: {},
        at: this.options.now(),
      });
      return "handled";
    }
    await this.holdUntil(wakeup, this.nextWake(step, run, stepRun, waiting));
    return "deferred";
  }

  /** When a step that is still waiting is looked at again. A CI wait is read first. */
  private nextWake(
    step: CompiledWaitStep,
    run: AcceptedTriggerRunRecord,
    stepRun: WorkflowStepRunRecord,
    waiting: WaitingStep | undefined,
  ): Date {
    if (waiting?.wait === "delay") return new Date(waiting.until);
    if (waiting?.wait !== "github_checks" || step.wait.type !== "github_checks") {
      return stepRun.deadlineAt ?? this.options.now();
    }
    return this.readChecks({ projectId: run.projectId, wait: step.wait, stepRun, waiting });
  }

  private readChecks(input: ChecksRead): Date {
    const now = this.options.now();
    // A running CI wait always has a deadline. Past it no read is made; deadline recovery ends it.
    const deadline = input.stepRun.deadlineAt ?? now;
    if (now >= deadline) return deadline;
    return new Date(Math.min(deadline.getTime(), now.getTime() + this.checks.read(input)));
  }

  /** Answers a waiting approval. The first answer wins; anything later is told nothing waits. */
  async decide(request: WaitDecisionRequest): Promise<WaitDecisionResult> {
    const { database } = this.options;
    const found = await this.findStep(request);
    if ("status" in found) return found;
    const { stepRun } = found;
    const now = this.options.now();
    if (!awaitsApproval(stepRun, now)) return { status: "step_not_waiting" };
    const approved = request.decision === "approved";
    const decisionId = randomUUID();
    const ended = await database.updateWorkflowScriptStep(stepRun.id, {
      status: approved ? "succeeded" : "failed",
      output: {
        decision: request.decision,
        decided_by: request.decidedBy,
        decisionId,
      },
      ...(approved ? {} : { failureReason: APPROVAL_REJECTED_REASON }),
      at: now,
    });
    if (readApprovalAnswer(ended?.output)?.decisionId !== decisionId) {
      return { status: "step_not_waiting" };
    }
    return { status: approved ? "succeeded" : "failed" };
  }

  private async findStep(
    request: WaitDecisionRequest,
  ): Promise<{ stepRun: WorkflowStepRunRecord } | WaitDecisionResult> {
    const { database } = this.options;
    const run = await database.findTriggerRunById(request.runId);
    if (run === undefined || run.organizationId !== request.organizationId) {
      return { status: "run_not_found" };
    }
    if (!request.mayDecide(run)) return { status: "forbidden" };
    const steps = await database.listWorkflowStepRunsForTriggerRun(run.id);
    const stepRun = steps.find((candidate) => candidate.stepId === request.stepId);
    return stepRun === undefined ? { status: "run_not_found" } : { stepRun };
  }

  private async holdUntil(wakeup: WorkflowWakeupRecord, until: Date): Promise<void> {
    if (wakeup.leaseExpiresAt === null) return;
    const now = this.options.now();
    // A decision that lands meanwhile clears the lease, so this release does not override it.
    await this.options.database.releaseWorkflowWakeup(
      wakeup.triggerRunId,
      now,
      wakeup.leaseExpiresAt,
      new Date(Math.max(until.getTime(), now.getTime() + RECHECK_MS)),
    );
  }
}

/** Only a wait step is running with no execution and an approval in its output. */
function awaitsApproval(stepRun: WorkflowStepRunRecord, now: Date): boolean {
  return (
    stepRun.status === "running" &&
    stepRun.agentExecutionId === null &&
    (stepRun.deadlineAt === null || stepRun.deadlineAt > now) &&
    readWaitingStep(stepRun.output)?.wait === "approval"
  );
}

function firstWake(waiting: WaitingStep, startedAt: Date, deadlineAt: Date): Date {
  if (waiting.wait === "delay") return new Date(waiting.until);
  if (waiting.wait === "approval") return deadlineAt;
  return new Date(Math.min(deadlineAt.getTime(), startedAt.getTime() + FIRST_READ_MS));
}

function waitingState(
  step: CompiledWaitStep,
  context: ExpressionContext,
  startedAt: Date,
): WaitingStep {
  if (step.wait.type === "delay") {
    return {
      wait: "delay",
      until: new Date(startedAt.getTime() + step.wait.delayMs).toISOString(),
    };
  }
  if (step.wait.type === "github_checks") return waitingChecks(step.wait, context, startedAt);
  const message =
    step.wait.message === undefined ? "" : renderExpressionTemplate(step.wait.message, context);
  if (message.length > MAX_APPROVAL_MESSAGE_LENGTH) {
    throw new Error(
      `The approval message of step ${step.id} is longer than ${String(MAX_APPROVAL_MESSAGE_LENGTH)} characters.`,
    );
  }
  return { wait: "approval", message };
}

export type DecideWaitStep = (request: WaitDecisionRequest) => Promise<WaitDecisionResult>;
