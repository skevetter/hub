export interface RunDaemonWait {
  daemonSlug: string;
  since: string;
}

interface WaitExecution {
  daemonId: string | null;
  launchIntent: { triggerRunId: string } | null;
}

interface WaitDaemon {
  slug: string;
  presence: "offline" | "connected";
  disconnectedAt: Date | null;
}

export interface DaemonWaitReader {
  findPendingAgentExecutions(): Promise<readonly WaitExecution[]>;
  findDaemonById(id: string): Promise<WaitDaemon | undefined>;
}

/** A running run whose daemon is offline is not failed: it resumes when the daemon reconnects. */
export async function readRunDaemonWait(
  database: DaemonWaitReader,
  runId: string,
): Promise<RunDaemonWait | undefined> {
  const pending = await database.findPendingAgentExecutions();
  for (const execution of pending) {
    if (execution.launchIntent?.triggerRunId !== runId || execution.daemonId === null) continue;
    const daemon = await database.findDaemonById(execution.daemonId);
    if (daemon?.presence === "offline" && daemon.disconnectedAt !== null) {
      return { daemonSlug: daemon.slug, since: daemon.disconnectedAt.toISOString() };
    }
  }
  return undefined;
}
