import type { Logger } from "pino";
import type { DaemonRecord } from "../db/types.js";

const SWEEP_INTERVAL_MS = 60_000;

interface PendingRun {
  id: string;
  daemonId: string | null;
}

interface DaemonPresence {
  presence: DaemonRecord["presence"];
  disconnectedAt: Date | null;
}

export interface DisconnectSweepOptions {
  database: {
    findPendingAgentExecutions(): Promise<readonly PendingRun[]>;
    findDaemonById(id: string): Promise<DaemonPresence | undefined>;
  };
  hasConnection(daemonId: string): boolean;
  failExecution(executionId: string, daemonId: string): Promise<unknown>;
  graceMs: number;
  now(): number;
  logger: Pick<Logger, "warn" | "error">;
  schedule(callback: () => Promise<void>, delayMs: number): () => void;
}

/**
 * Fails runs whose daemon has had no live connection for the whole grace period. The outage
 * start is the later of the stored disconnect time and the first sweep that saw the daemon
 * without a connection, so a Hub restart, a stale presence row, or a write that lags the socket
 * close never counts time the daemon may still have been connected.
 */
export class DisconnectSweep {
  private readonly absentSince = new Map<string, number>();
  private clear: (() => void) | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;

  constructor(private readonly options: DisconnectSweepOptions) {}

  start(): void {
    if (this.stopped || this.clear !== undefined || this.running !== undefined) return;
    this.clear = this.options.schedule(async () => {
      this.clear = undefined;
      this.running = this.sweep().catch((error: unknown) => {
        this.options.logger.error({ err: error }, "disconnect sweep failed");
      });
      try {
        await this.running;
      } finally {
        this.running = undefined;
        this.start();
      }
    }, SWEEP_INTERVAL_MS);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clear?.();
    this.clear = undefined;
    await this.running;
  }

  /** The daemon just became usable: an earlier absence says nothing about a later outage. */
  forget(daemonId: string): void {
    this.absentSince.delete(daemonId);
  }

  async sweep(): Promise<void> {
    const byDaemon = groupByDaemon(await this.options.database.findPendingAgentExecutions());
    for (const daemonId of this.absentSince.keys()) {
      if (!byDaemon.has(daemonId)) this.absentSince.delete(daemonId);
    }
    await Promise.all(
      Array.from(byDaemon, ([daemonId, executionIds]) => this.sweepDaemon(daemonId, executionIds)),
    );
  }

  private async sweepDaemon(daemonId: string, executionIds: readonly string[]): Promise<void> {
    try {
      const offlineMs = await this.offlineMs(daemonId);
      if (offlineMs === undefined) return;
      this.options.logger.warn(
        { daemonId, executionCount: executionIds.length, offlineMinutes: offlineMs / 60_000 },
        "failing runs whose daemon stayed offline past the grace period",
      );
      await Promise.all(executionIds.map((id) => this.settle(daemonId, id)));
    } catch (error) {
      this.options.logger.error({ err: error, daemonId }, "could not check an offline daemon");
    }
  }

  // Each run re-checks the daemon, so a reconnect during an earlier run's settlement saves the rest.
  private async settle(daemonId: string, executionId: string): Promise<void> {
    try {
      if ((await this.offlineMs(daemonId)) === undefined || this.stopped) return;
      await this.options.failExecution(executionId, daemonId);
    } catch (error) {
      this.options.logger.error(
        { err: error, daemonId, executionId },
        "failed to settle offline run",
      );
    }
  }

  private async offlineMs(daemonId: string): Promise<number | undefined> {
    const daemon = await this.options.database.findDaemonById(daemonId);
    if (daemon === undefined || this.options.hasConnection(daemonId)) {
      this.absentSince.delete(daemonId);
      return undefined;
    }
    const now = this.options.now();
    const observed = this.absentSince.get(daemonId) ?? now;
    this.absentSince.set(daemonId, observed);
    const stored =
      daemon.presence === "offline" && daemon.disconnectedAt !== null
        ? daemon.disconnectedAt.getTime()
        : observed;
    const offlineMs = now - Math.max(observed, stored);
    return offlineMs >= this.options.graceMs ? offlineMs : undefined;
  }
}

function groupByDaemon(executions: readonly PendingRun[]): Map<string, string[]> {
  const byDaemon = new Map<string, string[]>();
  for (const { id, daemonId } of executions) {
    if (daemonId === null) continue;
    const ids = byDaemon.get(daemonId);
    if (ids === undefined) byDaemon.set(daemonId, [id]);
    else ids.push(id);
  }
  return byDaemon;
}
