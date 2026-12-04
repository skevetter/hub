/** One timer per offline period; a timer that has fired stays until the daemon is cleared. */
export class OfflineWatches {
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly delayMs: number) {}

  start(daemonId: string, onElapsed: () => void): void {
    if (this.timers.has(daemonId)) return;
    const timer = setTimeout(onElapsed, this.delayMs);
    timer.unref();
    this.timers.set(daemonId, timer);
  }

  clear(daemonId: string): void {
    clearTimeout(this.timers.get(daemonId));
    this.timers.delete(daemonId);
  }

  clearAll(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
