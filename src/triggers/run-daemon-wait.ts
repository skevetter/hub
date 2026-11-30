export interface RunDaemonWait {
  daemonSlug: string;
  since: string;
}

interface WaitExecution {
  status: "spawning" | "running" | "succeeded" | "failed";
  daemonId: string | null;
}

interface WaitDaemon {
  slug: string;
  presence: "offline" | "connected";
  disconnectedAt: Date | null;
}

export interface DaemonWaitReader {
  findDaemonById(id: string): Promise<WaitDaemon | undefined>;
}

/** A running run whose daemon is offline is not failed: it resumes when the daemon reconnects. */
export async function readRunDaemonWait(
  database: DaemonWaitReader,
  executions: readonly (WaitExecution | undefined)[],
): Promise<RunDaemonWait | undefined> {
  for (const execution of executions) {
    const daemonId = pendingDaemonId(execution);
    if (daemonId === null) continue;
    const daemon = await database.findDaemonById(daemonId);
    if (daemon?.presence === "offline" && daemon.disconnectedAt !== null) {
      return { daemonSlug: daemon.slug, since: daemon.disconnectedAt.toISOString() };
    }
  }
  return undefined;
}

function pendingDaemonId(execution: WaitExecution | undefined): string | null {
  if (execution === undefined) return null;
  return execution.status === "spawning" || execution.status === "running"
    ? execution.daemonId
    : null;
}
