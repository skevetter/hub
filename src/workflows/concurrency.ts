import { MAX_CONCURRENCY_GROUP_LENGTH, type CompiledConcurrency } from "../config/concurrency.js";
import type { AcceptedTriggerRunRecord, TriggerRunRecord } from "../db/types.js";
import { SKIPPED_REJECTION_CODE, type SkipRejection } from "../triggers/invocation.js";
import type { ConcurrencySlot, ConcurrencyStore } from "./concurrency-store.js";
import { renderExpressionTemplate, type ExpressionContext } from "./expression.js";

/** The next run in line is looked at again after this long, whether or not anything woke it. */
export const CONCURRENCY_RETRY_MS = 5_000;
/**
 * A run further back cannot start before the one ahead of it, so it waits far longer: a deep queue
 * looked at as often as its head would take the worker from every other run.
 */
export const CONCURRENCY_BEHIND_RETRY_MS = 60_000;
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

export interface ConcurrencyArrival {
  projectId: string;
  concurrency: CompiledConcurrency;
  context: ExpressionContext;
}

/** What an arriving event of a `skip` trigger gets: the slot it takes, or why it is skipped. */
export type ArrivalVerdict = { slot?: ClaimedSlot } | { rejection: SkipRejection };

/** A run which is created already holding a place in its group. */
export interface ClaimedSlot {
  group: string;
  startedAt: Date;
}

/** Holds a run before its first step until its trigger has room for it. */
export class ConcurrencyGate {
  /** The arrivals in progress, by slot. Hub is one process, so this orders them all. */
  private readonly arriving = new Map<string, Promise<unknown>>();

  constructor(private readonly options: ConcurrencyGateOptions) {}

  /**
   * Creates the run of a `skip` trigger, holding a slot, or the record of its being skipped. One
   * slot's events are taken one at a time, so that two at once cannot both find it free.
   */
  async arrive<Result>(
    { projectId, concurrency, context }: ConcurrencyArrival,
    create: (verdict: ArrivalVerdict) => Promise<Result>,
  ): Promise<Result> {
    let group: string;
    try {
      group = groupKey(concurrency, context);
    } catch {
      // The run is accepted, and the gate fails it with the reason before its first step.
      return create({});
    }
    const key = `${projectId}:${group}`;
    const turn = (this.arriving.get(key) ?? Promise.resolve()).then(async () =>
      create(await this.verdictFor(concurrency, { projectId, group })),
    );
    const settled = turn.catch(() => undefined);
    this.arriving.set(key, settled);
    try {
      return await turn;
    } finally {
      if (this.arriving.get(key) === settled) this.arriving.delete(key);
    }
  }

  private async verdictFor(
    { scope, limit }: CompiledConcurrency,
    slot: ConcurrencySlot,
  ): Promise<ArrivalVerdict> {
    const occupants = await this.options.store.occupants(slot);
    const [holder] = occupants;
    if (holder === undefined || occupants.length < limit) {
      return { slot: { group: slot.group, startedAt: this.options.now() } };
    }
    return {
      rejection: { code: SKIPPED_REJECTION_CODE, trigger: scope, limit, runId: holder },
    };
  }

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
    if (verdict.kind === "start") {
      await this.started(concurrency, { projectId: run.projectId, group });
      return verdict;
    }
    if (verdict.kind === "wait") return this.waitFor(verdict);
    for (const runId of verdict.runIds) {
      if (await this.options.cancel(run, runId)) await store.markSuperseded(runId, run.id);
    }
    return this.retryIn(CONCURRENCY_SUPERSEDE_RETRY_MS);
  }

  /** Wakes the next run in line. The retry covers a slot freed without this being called. */
  async released(run: TriggerRunRecord): Promise<void> {
    if (run.outcome !== "accepted" || run.concurrencyGroup == null) return;
    await this.wakeNext({ projectId: run.projectId, group: run.concurrencyGroup });
  }

  /** Another slot may be free, and the run behind the one just started is not looking often. */
  private async started({ limit }: CompiledConcurrency, slot: ConcurrencySlot): Promise<void> {
    if (limit > 1) await this.wakeNext(slot);
  }

  private waitFor({ behind }: { behind?: boolean }): ConcurrencyAdmission {
    return this.retryIn(behind === true ? CONCURRENCY_BEHIND_RETRY_MS : CONCURRENCY_RETRY_MS);
  }

  private async wakeNext(slot: ConcurrencySlot): Promise<void> {
    const next = await this.options.store.oldestWaiting(slot);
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
