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
  lastSeenAt: Date;
}

export interface Outage {
  daemonId: string;
  epoch: number;
}

interface Absence {
  since: number;
  epoch: number;
}

export interface DisconnectSweepOptions {
  database: {
    findPendingAgentExecutions(): Promise<readonly PendingRun[]>;
    findDaemonById(id: string): Promise<DaemonPresence | undefined>;
  };
  hasConnection(daemonId: string): boolean;
  /** True when the shared row shows another Hub machine holding the daemon's socket. */
  holdsPeerConnection(daemonId: string, daemon: DaemonPresence): boolean;
  /** Changes every time the daemon becomes usable, so an outage can be told from the next one. */
  usableEpoch(daemonId: string): number;
  failExecution(executionId: string, outage: Outage): Promise<unknown>;
  graceMs: number;
  now(): number;
  logger: Pick<Logger, "warn" | "error">;
  schedule(callback: () => Promise<void>, delayMs: number): () => void;
}

/**
 * Fails runs whose daemon has had no live connection, on this Hub or a peer, for the whole grace
 * period. The outage
 * start is the later of the stored disconnect time and the first sweep that saw the daemon
 * without a connection, so a Hub restart, a stale presence row, or a write that lags the socket
 * close never counts time the daemon may still have been connected.
 */
export class DisconnectSweep {
  private readonly absences = new Map<string, Absence>();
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

  async sweep(): Promise<void> {
    const byDaemon = groupByDaemon(await this.options.database.findPendingAgentExecutions());
    for (const daemonId of this.absences.keys()) {
      if (!byDaemon.has(daemonId)) this.absences.delete(daemonId);
    }
    await Promise.all(
      Array.from(byDaemon, ([daemonId, executionIds]) => this.sweepDaemon(daemonId, executionIds)),
    );
  }

  private async sweepDaemon(daemonId: string, executionIds: readonly string[]): Promise<void> {
    try {
      const expired = await this.expiredOutage(daemonId);
      if (expired === undefined) return;
      const outage = { daemonId, epoch: expired.epoch };
      this.options.logger.warn(
        {
          daemonId,
          executionCount: executionIds.length,
          offlineMinutes: expired.offlineMs / 60_000,
        },
        "failing runs whose daemon stayed offline past the grace period",
      );
      await Promise.all(executionIds.map((id) => this.settle(outage, id)));
    } catch (error) {
      this.options.logger.error({ err: error, daemonId }, "could not check an offline daemon");
    }
  }

  // Each run re-checks the daemon, so a reconnect during an earlier run's settlement saves the rest.
  private async settle(outage: Outage, executionId: string): Promise<void> {
    try {
      const current = await this.expiredOutage(outage.daemonId);
      if (current?.epoch !== outage.epoch || this.stopped) return;
      await this.options.failExecution(executionId, outage);
    } catch (error) {
      this.options.logger.error(
        { err: error, daemonId: outage.daemonId, executionId },
        "failed to settle offline run",
      );
    }
  }

  private async expiredOutage(
    daemonId: string,
  ): Promise<(Outage & { offlineMs: number }) | undefined> {
    const daemon = await this.options.database.findDaemonById(daemonId);
    if (
      daemon === undefined ||
      this.options.hasConnection(daemonId) ||
      this.options.holdsPeerConnection(daemonId, daemon)
    ) {
      this.absences.delete(daemonId);
      return undefined;
    }
    const now = this.options.now();
    const epoch = this.options.usableEpoch(daemonId);
    const known = this.absences.get(daemonId);
    const absence = known?.epoch === epoch ? known : { since: now, epoch };
    this.absences.set(daemonId, absence);
    const stored =
      daemon.presence === "offline" && daemon.disconnectedAt !== null
        ? daemon.disconnectedAt.getTime()
        : absence.since;
    const offlineMs = now - Math.max(absence.since, stored);
    return offlineMs >= this.options.graceMs ? { daemonId, epoch, offlineMs } : undefined;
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
