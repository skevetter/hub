import type { AgentExecutionRecord } from "../db/types.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";

/** How long a script is held for an archive that is on its way but has not been confirmed. */
export const ARCHIVE_WAIT_MS = 60_000;

interface Directory {
  daemonId: string;
  cwd: string;
}

interface WaitingArchive extends Directory {
  /** When nothing stood in its way any more; `null` while a script still does. */
  freeSince: number | null;
}

/** What is read of an agent's execution to tell which directory its archive closes. */
export type ArchiveCandidate = Pick<
  AgentExecutionRecord,
  "id" | "daemonId" | "hubAction" | "completedAt"
> & {
  launchIntent: {
    environment: Pick<LaunchMachineIntent["environment"], "cwd" | "worktree">;
  } | null;
};

/**
 * Keeps workspace archives and script terminals in one directory apart, across runs. The daemon
 * puts a script's terminal in whatever workspace is open on its directory, and archiving that
 * workspace ends the terminals in it.
 *
 * Neither side can deadlock: an archive waits only for scripts that hold the directory, and a
 * script takes it before looking for archives and gives it back instead of waiting with it.
 */
export class DirectoryUse {
  private readonly scripts = new Set<Directory>();
  private readonly archives = new Map<string, WaitingArchive>();
  private readonly listeners = new Set<(daemonId: string) => void>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Takes a directory for a script. Call the result to give it back. */
  takeForScript(daemonId: string, cwd: string): () => void {
    const held = { daemonId, cwd };
    this.scripts.add(held);
    return () => {
      if (!this.scripts.delete(held)) return;
      let freed = false;
      for (const archive of this.archives.values()) {
        if (archive.freeSince !== null || this.scriptIn(archive)) continue;
        archive.freeSince = this.now();
        freed = true;
      }
      if (freed) for (const listener of this.listeners) listener(daemonId);
    };
  }

  /** Called with the daemon whenever an archive that was waiting may now be sent. */
  onArchiveFreed(listener: (daemonId: string) => void): void {
    this.listeners.add(listener);
  }

  /** True when the execution's workspace may be archived now. Otherwise it is remembered. */
  mayArchive(execution: ArchiveCandidate): boolean {
    const directory = archiveDirectory(execution);
    if (directory === undefined) return true;
    const blocked = this.scriptIn(directory);
    this.archives.set(execution.id, { ...directory, freeSince: blocked ? null : this.now() });
    return !blocked;
  }

  archived(executionId: string): void {
    this.archives.delete(executionId);
  }

  /** Executions on a daemon whose archive was held back and has not been confirmed since. */
  waitingArchives(daemonId: string): string[] {
    return [...this.archives]
      .filter(([, archive]) => archive.daemonId === daemonId && archive.freeSince !== null)
      .map(([executionId]) => executionId);
  }

  /**
   * True while a script in `cwd` must wait for one of these pending archives: one the agent has
   * only just asked for, or one that was held back for another script.
   */
  archiveBlocksScript(
    pending: readonly ArchiveCandidate[],
    daemonId: string,
    cwd: string,
  ): boolean {
    const since = this.now() - ARCHIVE_WAIT_MS;
    return pending.some((execution) => {
      const directory = archiveDirectory(execution);
      if (execution.hubAction !== "archive" || directory === undefined) return false;
      if (directory.daemonId !== daemonId || !covers(directory.cwd, cwd)) return false;
      const waiting = this.archives.get(execution.id);
      if (waiting !== undefined) return waiting.freeSince === null || waiting.freeSince >= since;
      return execution.completedAt !== null && execution.completedAt.getTime() >= since;
    });
  }

  private scriptIn(archive: Directory): boolean {
    return [...this.scripts].some(
      (script) => script.daemonId === archive.daemonId && covers(archive.cwd, script.cwd),
    );
  }
}

/** The directory whose workspace an archive closes. A worktree is its own directory. */
function archiveDirectory(execution: ArchiveCandidate): Directory | undefined {
  const environment = execution.launchIntent?.environment;
  if (execution.daemonId === null || environment === undefined) return undefined;
  if (environment.worktree !== undefined) return undefined;
  return { daemonId: execution.daemonId, cwd: environment.cwd };
}

/** A terminal opened in `inner` can land in a workspace open on `outer`. */
function covers(outer: string, inner: string): boolean {
  const trimmed = outer.replace(/[/\\]+$/u, "");
  const other = inner.replace(/[/\\]+$/u, "");
  return other === trimmed || other.startsWith(`${trimmed}/`) || other.startsWith(`${trimmed}\\`);
}
