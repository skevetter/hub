/** The longest a written idle deadline is trusted before another event refreshes it. */
const MAX_IDLE_REFRESH_INTERVAL_MS = 15_000;

/** Events that only say the agent is still busy. Every other type is always handled in full. */
const REPEATABLE_EVENTS: ReadonlySet<string> = new Set(["timeline", "attention_required"]);

/**
 * How long one idle deadline write covers the events after it. The deadline is stored this much
 * later than it falls, so a skipped event never leaves it earlier than the true one.
 */
export function idleRefreshInterval(idleTimeoutMs: number): number {
  return Math.min(MAX_IDLE_REFRESH_INTERVAL_MS, Math.floor(idleTimeoutMs / 4));
}

/**
 * What Hub already knows about each execution, so that a stream of events from a busy agent does
 * not read and write the database once per event.
 */
export class StreamEventBudget {
  private readonly refreshed = new Map<string, { observedAt: number; interval: number }>();
  private readonly awaitingArchive = new Set<string>();

  /** Whether the last written idle deadline already accounts for this event. */
  coversIdleRefresh(executionId: string, eventType: string, observedAt: Date): boolean {
    const last = this.refreshed.get(executionId);
    return (
      last !== undefined &&
      REPEATABLE_EVENTS.has(eventType) &&
      observedAt.getTime() - last.observedAt < last.interval
    );
  }

  noteIdleRefresh(executionId: string, observedAt: Date, idleTimeoutMs: number): void {
    this.refreshed.set(executionId, {
      observedAt: observedAt.getTime(),
      interval: idleRefreshInterval(idleTimeoutMs),
    });
  }

  /** A status write that moved the deadline replaced what the last stream event wrote. */
  noteStatusWrite(
    executionId: string,
    before: { idleDeadlineAt: Date | null },
    after: { idleDeadlineAt: Date | null },
  ): void {
    if (before.idleDeadlineAt?.getTime() !== after.idleDeadlineAt?.getTime()) {
      this.forgetIdleRefresh(executionId);
    }
  }

  /** Something else may have moved the stored deadline, so the next event writes it again. */
  forgetIdleRefresh(executionId: string): void {
    this.refreshed.delete(executionId);
  }

  /** A succeeded execution whose agent is archived once the daemon shows it has stopped. */
  awaitArchive(executionId: string): void {
    this.awaitingArchive.add(executionId);
  }

  awaitsArchive(executionId: string): boolean {
    return this.awaitingArchive.has(executionId);
  }

  release(executionId: string): void {
    this.refreshed.delete(executionId);
    this.awaitingArchive.delete(executionId);
  }

  clear(): void {
    this.refreshed.clear();
    this.awaitingArchive.clear();
  }
}
