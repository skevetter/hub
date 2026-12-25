import { readDaemonWaitMark } from "../daemons/capacity-mark.js";
import type { CapacityStore, FullDaemon } from "../daemons/capacity-store.js";
import type { WorkflowStepRunRecord, WorkflowWakeupRecord } from "../db/types.js";

/** The next run in line for a daemon is looked at again after this long. */
export const DAEMON_FULL_RETRY_MS = 5_000;
/** A run further back cannot start before the one ahead of it, so it waits longer. */
export const DAEMON_FULL_BEHIND_RETRY_MS = 30_000;

export interface DaemonCapacityOptions {
  store: CapacityStore;
  now: () => Date;
  dispatchableDaemonIds: (() => readonly string[]) | undefined;
  release: (runId: string, now: Date, lease: Date, retryAt: Date) => Promise<void>;
  wake: (runId: string) => Promise<void>;
}

/** Holds an agent step while every daemon it could run on has all the agents it may. */
export class DaemonCapacityGate {
  constructor(private readonly options: DaemonCapacityOptions) {}

  /**
   * Looks again at a step already marked as waiting, before anything about it is prepared: that
   * can read from the trigger's provider, which a queue must not do every few seconds.
   */
  async stillWaiting(
    stepRun: WorkflowStepRunRecord,
    wakeup: WorkflowWakeupRecord,
  ): Promise<boolean> {
    const mark = stepRun.status === "pending" ? readDaemonWaitMark(stepRun.output) : undefined;
    if (mark === undefined) return false;
    const dispatchable = this.options.dispatchableDaemonIds?.();
    const online = mark.daemons.filter((id) => dispatchable?.includes(id) !== false);
    const full = await this.options.store.full(online, {
      runId: wakeup.triggerRunId,
      stepRunId: stepRun.id,
      agentKey: mark.agent_key,
    });
    const [first] = full;
    if (first === undefined || full.length < online.length) return false;
    await this.options.store.markWaiting(stepRun.id, {
      ...mark,
      daemon: first.daemon,
      agents: first.agents,
      limit: first.limit,
    });
    await this.hold(wakeup, first);
    return true;
  }

  async hold(wakeup: WorkflowWakeupRecord, { behind }: FullDaemon): Promise<void> {
    const lease = wakeup.leaseExpiresAt;
    if (lease === null) return;
    const delay = behind ? DAEMON_FULL_BEHIND_RETRY_MS : DAEMON_FULL_RETRY_MS;
    const now = this.options.now();
    await this.options.release(wakeup.triggerRunId, now, lease, new Date(now.getTime() + delay));
  }

  /** A step which took a place may leave another free, and the next in line may not look soon. */
  async started(next: string | undefined): Promise<void> {
    if (next !== undefined) await this.options.wake(next);
  }
}
