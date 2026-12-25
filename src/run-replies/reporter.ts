import type { OnRunReplyAnswer } from "../daemons/reply-capture.js";
import { sourceDestination } from "../held-replies/source.js";
import type { AcceptedTriggerRunRecord, Database, WorkflowStepRunRecord } from "../db/types.js";
import type { FinalReplyAnswer } from "./format.js";
import type { LinearRunReplyWriter } from "./linear.js";
import type { RunReplyFailure, RunReplyRecord, RunReplyScope } from "./store.js";

const POLL_MS = 2_000;
// Recovery only handles rows older than the grace period, so idle checks can be rare.
const IDLE_POLL_MS = 30_000;
const RECOVERY_GRACE_MS = 120_000;
const MISSING_PROVIDER_GRACE_MS = 600_000;
const PROVIDER_TIMEOUT_MS = 15_000;

interface ReporterOptions {
  database: Database;
  writer: () => LinearRunReplyWriter | undefined;
  perHour: number;
  onFailure?: () => void;
}

interface CapturedRun {
  scope: RunReplyScope;
  answers: Map<string, FinalReplyAnswer | null>;
}

export class RunReplyReporter {
  private readonly captured = new Map<string, CapturedRun>();
  private readonly shutdown = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wakeAt = Infinity;
  private started = false;
  private processing: Promise<void> | undefined;

  constructor(private readonly options: ReporterOptions) {}

  capture: OnRunReplyAnswer = (scope, executionId, answer) => {
    if (this.shutdown.signal.aborted) return;
    let captured = this.captured.get(scope.runId);
    if (captured === undefined) {
      captured = { scope, answers: new Map() };
      this.captured.set(scope.runId, captured);
    }
    captured.answers.set(executionId, answer);
    this.schedule(POLL_MS);
  };

  start(): void {
    if (this.started || this.shutdown.signal.aborted) return;
    this.started = true;
    this.schedule(POLL_MS);
  }

  // A pending wake is never pushed back, so a steady stream of captures cannot starve a cycle.
  // A captured answer needs the fast cadence; with none waiting a slow check is enough.
  private schedule(delay: number): void {
    if (!this.started || this.shutdown.signal.aborted) return;
    const due = Date.now() + delay;
    if (this.timer !== undefined && this.wakeAt <= due) return;
    clearTimeout(this.timer);
    this.wakeAt = due;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.wakeAt = Infinity;
      void this.processAvailable()
        .catch(() => {
          if (!this.shutdown.signal.aborted) this.options.onFailure?.();
        })
        .finally(() => this.schedule(this.captured.size > 0 ? POLL_MS : IDLE_POLL_MS));
    }, delay).unref();
  }

  processAvailable(): Promise<void> {
    this.processing ??= this.process().finally(() => {
      this.processing = undefined;
    });
    return this.processing;
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer);
    this.shutdown.abort();
    this.captured.clear();
    await this.processing?.catch(() => undefined);
  }

  private async process(): Promise<void> {
    // Snapshot the work so a dispatch finishing while we await cannot lengthen this cycle.
    const captured = Array.from(this.captured.values());
    for (const entry of captured) {
      if (this.shutdown.signal.aborted) return;
      if (await this.deliverCaptured(entry)) this.captured.delete(entry.scope.runId);
    }
    if (!this.shutdown.signal.aborted) await this.recover();
  }

  /** Keeps the capture available while the workflow can still fail. */
  private async deliverCaptured({ scope, answers }: CapturedRun): Promise<boolean> {
    const { database } = this.options;
    const run = await database.findTriggerRunForOrganization(scope.organizationId, scope.runId);
    if (run?.outcome !== "accepted") return true;
    if (run.status === "running") return false;
    if (run.status !== "succeeded") {
      await database.runReplies.finish({ ...scope, from: "pending", failure: "run_unsuccessful" });
      return true;
    }
    const steps = await database.listWorkflowStepRunsForTriggerRun(run.id);
    const answer = finalCapturedAnswer(steps, answers);
    if (answer !== undefined && !(await this.hold(run, answer))) await this.post(run, answer);
    return true;
  }

  private async post(run: AcceptedTriggerRunRecord, answer: FinalReplyAnswer | null) {
    const { database, perHour } = this.options;
    const scope = { organizationId: run.organizationId, runId: run.id };
    const deliverable = prepareCapturedReply(answer, this.options.writer());
    if ("failure" in deliverable) {
      await database.runReplies.finish({ ...scope, from: "pending", failure: deliverable.failure });
      return;
    }
    const { writer } = deliverable;
    const signal = this.providerSignal();
    try {
      await writer.post(run, deliverable.answer, perHour, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
      if (!this.shutdown.signal.aborted) {
        await database.runReplies.finish({
          ...scope,
          from: "pending",
          failure: "connection_unavailable",
        });
      }
    }
  }

  /** Records the answer of a run that holds its replies; false for every other run. */
  private async hold(run: AcceptedTriggerRunRecord, answer: FinalReplyAnswer | null) {
    const { database } = this.options;
    const scope = { organizationId: run.organizationId, runId: run.id };
    if (!(await database.heldReplies.holds(scope.organizationId, scope.runId))) return false;
    if (answer !== null) {
      await database.heldReplies.record({
        ...scope,
        kind: "reply",
        dedupeKey: "final_reply",
        destination: sourceDestination(run.triggerContext),
        body: answer.text,
      });
    }
    await database.runReplies.finish({
      ...scope,
      from: "pending",
      failure: answer === null ? "empty_answer" : "held_for_test",
    });
    return true;
  }

  private async recover(): Promise<void> {
    const { database } = this.options;
    const now = Date.now();
    const due = await database.runReplies.recoverable(new Date(now - RECOVERY_GRACE_MS));
    for (const delivery of due.slice(0, 4)) {
      if (this.shutdown.signal.aborted) return;
      const { organizationId, runId } = delivery;
      const run = await database.findTriggerRunForOrganization(organizationId, runId);
      if (run?.outcome !== "accepted") continue;
      if (delivery.state === "pending") {
        await database.runReplies.finish({
          organizationId,
          runId,
          from: "pending",
          failure: await this.pendingFailure(run),
        });
      } else if (delivery.state === "sending") {
        await this.repair(run, delivery, now);
      }
    }
  }

  private async pendingFailure(run: AcceptedTriggerRunRecord): Promise<RunReplyFailure> {
    if (run.status !== "succeeded") return "run_unsuccessful";
    const steps = await this.options.database.listWorkflowStepRunsForTriggerRun(run.id);
    return steps.some((step) => step.agentExecutionId !== null)
      ? "answer_unavailable"
      : "no_agent_step";
  }

  private async repair(run: AcceptedTriggerRunRecord, delivery: RunReplyRecord, now: number) {
    const writer = this.options.writer();
    if (writer !== undefined) {
      const signal = this.providerSignal();
      try {
        await writer.repair(run, delivery, signal);
      } catch (error) {
        if (!signal.aborted) throw error;
        if (!this.shutdown.signal.aborted) await this.declineUnconfirmed(delivery);
      }
    } else if (
      delivery.attemptedAt !== null &&
      delivery.attemptedAt.getTime() <= now - MISSING_PROVIDER_GRACE_MS
    ) {
      await this.declineUnconfirmed(delivery);
    }
  }

  private declineUnconfirmed({ organizationId, runId }: RunReplyScope) {
    return this.options.database.runReplies.finish({
      organizationId,
      runId,
      from: "sending",
      failure: "delivery_unconfirmed",
    });
  }

  private providerSignal(): AbortSignal {
    return AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(PROVIDER_TIMEOUT_MS)]);
  }
}

function finalCapturedAnswer(
  steps: readonly WorkflowStepRunRecord[],
  answers: ReadonlyMap<string, FinalReplyAnswer | null>,
) {
  const last = steps.findLast((step) => step.agentExecutionId !== null);
  return last?.agentExecutionId == null ? undefined : answers.get(last.agentExecutionId);
}

function prepareCapturedReply(
  answer: FinalReplyAnswer | null,
  writer: LinearRunReplyWriter | undefined,
) {
  if (answer === null) return { failure: "empty_answer" } as const;
  if (writer === undefined) return { failure: "connection_unavailable" } as const;
  return { answer, writer };
}
