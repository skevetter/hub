export interface WorkerCycleWork {
  /** Overdue deadlines and runs that lost their wakeup. */
  maintenance: boolean;
  /** Completion notifications that no event kicked. */
  terminalRecovery: boolean;
}

export interface WorkerCadenceOptions {
  maintenanceIntervalMs: number;
  terminalRecoveryIntervalMs: number;
}

export const DEFAULT_MAINTENANCE_INTERVAL_MS = 5_000;
export const DEFAULT_TERMINAL_RECOVERY_INTERVAL_MS = 1_000;
export const FULL_WORKER_CYCLE: WorkerCycleWork = { maintenance: true, terminalRecovery: true };

/**
 * The worker claims a wakeup every tick, but the recovery statements are safety nets that scan
 * every running run. They run on slower clocks so an idle Hub does not repeat them 4 times a second.
 */
export class WorkerCadence {
  private lastMaintenanceAt = Number.NEGATIVE_INFINITY;
  private lastTerminalRecoveryAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly options: WorkerCadenceOptions) {}

  due(nowMs: number): WorkerCycleWork {
    return {
      maintenance: nowMs - this.lastMaintenanceAt >= this.options.maintenanceIntervalMs,
      terminalRecovery:
        nowMs - this.lastTerminalRecoveryAt >= this.options.terminalRecoveryIntervalMs,
    };
  }

  /** A restarted worker has no history, so its first tick runs every recovery statement. */
  reset(): void {
    this.lastMaintenanceAt = Number.NEGATIVE_INFINITY;
    this.lastTerminalRecoveryAt = Number.NEGATIVE_INFINITY;
  }

  /** A cycle that claimed work can race a completion, so the next tick recovers too. */
  expediteMaintenance(): void {
    this.lastMaintenanceAt = Number.NEGATIVE_INFINITY;
  }

  /** Call only for a cycle that actually started, so a skipped tick stays due. */
  started(work: WorkerCycleWork, nowMs: number): void {
    if (work.maintenance) this.lastMaintenanceAt = nowMs;
    if (work.terminalRecovery) this.lastTerminalRecoveryAt = nowMs;
  }
}
