import { MAX_CONCURRENCY_GROUP_LENGTH, type CompiledConcurrency } from "../config/concurrency.js";
import type { AcceptedTriggerRunRecord, TriggerRunRecord } from "../db/types.js";
import type { ConcurrencyStore } from "./concurrency-store.js";
import { renderExpressionTemplate, type ExpressionContext } from "./expression.js";

/** A waiting run is looked at again after this long, whether or not anything woke it. */
export const CONCURRENCY_RETRY_MS = 5_000;
/** Runs told to make way are given this long to finish doing so. */
export const CONCURRENCY_SUPERSEDE_RETRY_MS = 1_000;

export const CONCURRENCY_GROUP_INVALID_REASON = "concurrency_group_invalid";

export interface ConcurrencyGateOptions {
  store: ConcurrencyStore;
  now: () => Date;
  /** Cancels a run which a newer one replaces. False when it has to be left alone. */
  cancel: (run: AcceptedTriggerRunRecord, runId: string) => Promise<boolean>;
  wake: (runId: string) => Promise<void>;
}

export type ConcurrencyAdmission =
  | { kind: "start" }
  | { kind: "retry"; at: Date }
  | { kind: "invalid_group"; error: unknown };

export interface ConcurrencyCandidate {
  run: AcceptedTriggerRunRecord;
  trigger: { concurrency?: CompiledConcurrency | undefined };
  steps: readonly { status: string }[];
  context: ExpressionContext;
}

/** Holds a run before its first step until its trigger has room for it. */
export class ConcurrencyGate {
  constructor(private readonly options: ConcurrencyGateOptions) {}

  /** A run which already started a step holds its slot, or began without a limit. */
  async admit({
    run,
    trigger,
    steps,
    context,
  }: ConcurrencyCandidate): Promise<ConcurrencyAdmission> {
    const { concurrency } = trigger;
    if (concurrency === undefined || run.concurrencyStartedAt != null) return { kind: "start" };
    if (steps.some((step) => step.status !== "pending")) return { kind: "start" };
    let group: string;
    try {
      group = run.concurrencyGroup ?? groupKey(concurrency, context);
    } catch (error) {
      return { kind: "invalid_group", error };
    }
    const { store, now } = this.options;
    const verdict = await store.admit({
      runId: run.id,
      projectId: run.projectId,
      group,
      limit: concurrency.limit,
      whenFull: concurrency.whenFull,
      now: now(),
    });
    if (verdict.kind === "start") return verdict;
    if (verdict.kind === "wait") return this.retryIn(CONCURRENCY_RETRY_MS);
    for (const runId of verdict.runIds) {
      if (await this.options.cancel(run, runId)) await store.markSuperseded(runId, run.id);
    }
    return this.retryIn(CONCURRENCY_SUPERSEDE_RETRY_MS);
  }

  /** Wakes the next run in line. The retry covers a slot freed without this being called. */
  async released(run: TriggerRunRecord): Promise<void> {
    if (run.outcome !== "accepted" || run.concurrencyGroup == null) return;
    const next = await this.options.store.oldestWaiting({
      projectId: run.projectId,
      group: run.concurrencyGroup,
    });
    if (next !== undefined) await this.options.wake(next);
  }

  private retryIn(delayMs: number): ConcurrencyAdmission {
    return { kind: "retry", at: new Date(this.options.now().getTime() + delayMs) };
  }
}

/** Trigger names hold no colon, so the name and the group cannot run into each other. */
function groupKey(concurrency: CompiledConcurrency, context: ExpressionContext): string {
  if (concurrency.group === undefined) return `${concurrency.scope}:`;
  const group = renderExpressionTemplate(concurrency.group, context);
  if (group.trim().length === 0) throw new Error("the concurrency group is blank");
  if (group.length > MAX_CONCURRENCY_GROUP_LENGTH) {
    throw new Error("the concurrency group is longer than 200 characters");
  }
  return `${concurrency.scope}:${group}`;
}
