import type { ChildProcess } from "node:child_process";

export class StaleTabLifecycle {
  private sequence = 0;
  private ready: number | null = null;
  private teardown: number | null = null;
  private childExit: { at: number; code: number | null; signal: NodeJS.Signals | null } | null =
    null;
  private lastRouteFetchStart: number | null = null;
  private firstRouteFetchFailure: { start: number; at: number } | null = null;

  watchChild(child: ChildProcess): void {
    child.once("exit", (code, signal) => {
      this.childExit = { at: ++this.sequence, code, signal };
    });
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
      childExit: this.childExit,
    })}`;
  }
}
