import type { Database, WorkflowWakeupRecord } from "../db/types.js";

const OFFLINE_DAEMON_RETRY_MS = 30_000;

export function parkWorkflowWakeup(
  database: Database,
  wakeup: WorkflowWakeupRecord,
  daemonId: string,
  now: Date,
): Promise<void> {
  return database.deferWorkflowWakeupForDaemon(wakeup.triggerRunId, wakeup.leaseExpiresAt, {
    daemonId,
    releasedAt: now,
    retryAt: new Date(now.getTime() + OFFLINE_DAEMON_RETRY_MS),
  });
}
