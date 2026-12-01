import type { Logger } from "pino";
import type { DaemonRecord } from "../db/types.js";

interface PendingRun {
  id: string;
  daemonId: string | null;
}

interface DaemonPresence {
  presence: DaemonRecord["presence"];
  disconnectedAt: Date | null;
}

interface DisconnectSweepOptions {
  database: {
    findPendingAgentExecutions(): Promise<readonly PendingRun[]>;
    findDaemonById(id: string): Promise<DaemonPresence | undefined>;
  };
  hasConnection(daemonId: string): boolean;
  failExecution(executionId: string, daemonId: string): Promise<unknown>;
  graceMs: number;
  bootAt: number;
  now(): number;
  logger: Pick<Logger, "warn" | "error">;
}

export async function sweepDisconnectedDaemons(options: DisconnectSweepOptions): Promise<void> {
  const executions = await options.database.findPendingAgentExecutions();
  const byDaemon = new Map<string, string[]>();
  for (const { id, daemonId } of executions) {
    if (daemonId === null) continue;
    const ids = byDaemon.get(daemonId);
    if (ids === undefined) byDaemon.set(daemonId, [id]);
    else ids.push(id);
  }
  for (const [daemonId, executionIds] of byDaemon) {
    if ((await eligibleOfflineTime(options, daemonId)) === undefined) continue;
    // Read again: a reconnect can land between the two reads.
    const offlineMs = await eligibleOfflineTime(options, daemonId);
    if (offlineMs === undefined) continue;
    options.logger.warn(
      { daemonId, executionCount: executionIds.length, offlineMinutes: offlineMs / 60_000 },
      "failing runs whose daemon stayed offline past the grace period",
    );
    for (const executionId of executionIds) {
      await failDisconnectedExecution(options, daemonId, executionId);
    }
  }
}

async function eligibleOfflineTime(
  options: DisconnectSweepOptions,
  daemonId: string,
): Promise<number | undefined> {
  const daemon = await options.database.findDaemonById(daemonId);
  if (daemon === undefined || options.hasConnection(daemonId)) return undefined;
  const offlineSince =
    daemon.presence === "offline" && daemon.disconnectedAt !== null
      ? Math.max(daemon.disconnectedAt.getTime(), options.bootAt)
      : options.bootAt;
  const offlineMs = options.now() - offlineSince;
  return offlineMs >= options.graceMs ? offlineMs : undefined;
}

async function failDisconnectedExecution(
  options: DisconnectSweepOptions,
  daemonId: string,
  executionId: string,
): Promise<void> {
  try {
    await options.failExecution(executionId, daemonId);
  } catch (error) {
    options.logger.error({ err: error, daemonId, executionId }, "failed to settle offline run");
  }
}
