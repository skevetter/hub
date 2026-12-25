import { readDaemonWaitMark } from "../daemons/capacity-mark.js";

/** Why the run is not moving: its daemon is offline, or has all the agents it may run. */
export type RunDaemonWait =
  | { daemonSlug: string; since: string }
  | { daemonSlug: string; agents: number; limit: number };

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
  steps: readonly { status: string; output: unknown }[] = [],
): Promise<RunDaemonWait | undefined> {
  for (const execution of executions) {
    const daemonId = pendingDaemonId(execution);
    if (daemonId === null) continue;
    const daemon = await database.findDaemonById(daemonId);
    if (daemon?.presence === "offline" && daemon.disconnectedAt !== null) {
      return { daemonSlug: daemon.slug, since: daemon.disconnectedAt.toISOString() };
    }
  }
  return readRoomWait(database, steps);
}

async function readRoomWait(
  database: DaemonWaitReader,
  steps: readonly { status: string; output: unknown }[],
): Promise<RunDaemonWait | undefined> {
  const mark = steps
    .filter(({ status }) => status === "pending")
    .map(({ output }) => readDaemonWaitMark(output))
    .find((found) => found !== undefined);
  if (mark === undefined) return undefined;
  const daemons = await Promise.all(mark.daemons.map((id) => database.findDaemonById(id)));
  const [first] = daemons;
  if (
    first?.presence === "offline" &&
    first.disconnectedAt !== null &&
    daemons.every((daemon) => daemon?.presence !== "connected")
  ) {
    return { daemonSlug: first.slug, since: first.disconnectedAt.toISOString() };
  }
  return { daemonSlug: mark.daemon, agents: mark.agents, limit: mark.limit };
}

function pendingDaemonId(execution: WaitExecution | undefined): string | null {
  if (execution === undefined) return null;
  return execution.status === "spawning" || execution.status === "running"
    ? execution.daemonId
    : null;
}
