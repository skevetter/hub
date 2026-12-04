import type { ChildProcess } from "node:child_process";

export class StaleTabLifecycle {
  private sequence = 0;
  private ready: number | null = null;
  private teardown: number | null = null;
  private childExit: { at: number; code: number | null; signal: NodeJS.Signals | null } | null =
    null;
  private childExited: Promise<void> | null = null;
  private lastRouteFetchStart: number | null = null;
  private firstRouteFetchFailure: { start: number; at: number } | null = null;

  watchChild(child: ChildProcess): void {
    this.childExited = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        this.childExit = { at: ++this.sequence, code, signal };
        resolve();
      });
    });
  }

  // A forced stop does not wait for the exit event, so give it a short bounded chance to
  // arrive before the line is written. A child that never exits must not hang the report.
  async settleChildExit(waitMs = 2_000): Promise<void> {
    if (this.childExited === null || this.childExit !== null) return;
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
    });
    await Promise.race([this.childExited, bound]);
    clearTimeout(timer);
  }

  appReady(): void {
    this.ready = ++this.sequence;
  }

  teardownStarted(): void {
    this.teardown = ++this.sequence;
  }

  async observeRouteFetch<T>(fetch: () => Promise<T>): Promise<T> {
    const start = ++this.sequence;
    this.lastRouteFetchStart = start;
    try {
      return await fetch();
    } catch (error) {
      this.firstRouteFetchFailure ??= { start, at: ++this.sequence };
      throw error;
    }
  }

  failureLine(status: string | undefined, expectedStatus: string): string | undefined {
    if (status === undefined || status === "passed" || status === "skipped") return undefined;
    if (status === expectedStatus) return undefined;
    return `stale-tab lifecycle ${JSON.stringify({
      ready: this.ready,
      lastRouteFetchStart: this.lastRouteFetchStart,
      firstRouteFetchFailure: this.firstRouteFetchFailure,
      teardown: this.teardown,
      childWatched: this.childExited !== null,
      childExit: this.childExit,
    })}`;
  }
}
