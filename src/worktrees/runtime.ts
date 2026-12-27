import { createHash } from "node:crypto";
import { ARCHIVE_WAIT_MS } from "../daemons/directory-use.js";
import { DaemonResponseLostError, type DaemonConnection } from "../daemons/protocol.js";
import { DaemonWorkspaceError, type WorkspaceConnection } from "../daemons/workspaces.js";
import type { AcceptedTriggerRunRecord, Database, WorkflowWakeupRecord } from "../db/types.js";
import { parkWorkflowWakeup } from "../workflows/wakeup.js";
import { NO_WORKTREE_PREFIX } from "./reasons.js";
import type { RunWorkspace } from "./store.js";

/** How long a run waits, from asking for its worktree, for the setup commands to finish. */
const SETUP_LIMIT_MS = 15 * 60_000;
/** A run held for its worktree is looked at again after this long. */
const RETRY_MS = 2_000;
const SWEEP_INTERVAL_MS = 60_000;

/** What is used of a daemon's connection. */
export type WorktreeDaemon = Pick<DaemonConnection, "workspaces" | "permissions">;

export interface RunWorktreeRequest {
  run: AcceptedTriggerRunRecord;
  daemonId: string;
  /** The checkout on the daemon that the worktree is made from. */
  repository: string;
  base: string;
  /** With `${{ paseo.execution.id }}` already rendered to the run. */
  branch: string;
}

export interface RunWorktreesOptions {
  database: Database;
  connection: (daemonId: string) => WorktreeDaemon | undefined;
  dispatchableDaemonIds: (() => readonly string[]) | undefined;
  /** Whether the run's trigger asks for the directory to stay after the run. */
  keeps: (run: AcceptedTriggerRunRecord) => Promise<boolean>;
  now: () => Date;
  report: (error: unknown, operation: string, diagnostic?: Record<string, unknown>) => void;
  failRun: (triggerRunId: string, reason: string, stepId: string) => Promise<void>;
}

type HeldWakeups = Omit<Database, "releaseWorkflowWakeup"> & {
  // The release forwards the stored lease even when it is null.
  releaseWorkflowWakeup(
    triggerRunId: string,
    now: Date,
    claimedLease: WorkflowWakeupRecord["leaseExpiresAt"],
    retryAt?: Date,
  ): Promise<void>;
};

/** The workspace is ready, or the wakeup was held for later, or the run was failed. */
export type RunWorktree = RunWorkspace & { path: string };

/**
 * One git worktree per run, for runs whose script and agent steps must share files. Hub records
 * what it will ask for, asks the daemon, waits for the worktree's setup, and removes it once the
 * run is over, retrying until the daemon confirms.
 */
export class RunWorktrees {
  private sweeping: Promise<void> | undefined;
  private lastSweepAt = 0;

  constructor(private readonly options: RunWorktreesOptions) {}

  async prepare(
    request: RunWorktreeRequest,
    step: { id: string; runId: string },
    wakeup: WorkflowWakeupRecord,
  ): Promise<RunWorktree | "deferred" | "failed"> {
    const { run } = request;
    const record = await this.options.database.runWorkspaces.claim({
      triggerRunId: run.id,
      organizationId: run.organizationId,
      daemonId: request.daemonId,
      workspaceId: worktreeWorkspaceId(run.id),
      repository: request.repository,
      base: request.base,
      branch: request.branch,
      createdAt: this.options.now(),
    });
    if (hasPath(record) && record.readyAt !== undefined) return record;
    if (this.options.dispatchableDaemonIds?.().includes(record.daemonId) === false) {
      await parkWorkflowWakeup(this.options.database, wakeup, record.daemonId, this.options.now());
      await this.options.database.capacity.markOffline(step.runId, [record.daemonId]);
      return "deferred";
    }
    try {
      const prepared = await this.provision(record);
      return prepared === "deferred" ? await this.hold(record, wakeup) : prepared;
    } catch (error) {
      if (error instanceof DaemonResponseLostError) return this.hold(record, wakeup);
      this.options.report(error, "workflow.worktree.prepare", {
        triggerRunId: run.id,
        stepId: step.id,
      });
      const message = error instanceof Error ? error.message : String(error);
      await this.options.failRun(run.id, `${NO_WORKTREE_PREFIX}${message}`, step.id);
      return "failed";
    }
  }

  /** The run's worktree, once it has one. */
  async find(triggerRunId: string): Promise<RunWorktree | undefined> {
    const record = await this.options.database.runWorkspaces.find(triggerRunId);
    return record !== undefined && hasPath(record) ? record : undefined;
  }

  /** Removes the worktree of a run that is over. Does nothing for one still running. */
  async release(triggerRunId: string): Promise<void> {
    const record = await this.options.database.runWorkspaces.find(triggerRunId);
    if (record === undefined) return;
    const ended = await this.options.database.runWorkspaces.listEnded(record.daemonId);
    const mine = ended.find((candidate) => candidate.triggerRunId === triggerRunId);
    if (mine !== undefined) await this.settle(mine);
  }

  /** Removes every ended run's worktree, or only those on one daemon. */
  sweep(daemonId?: string): Promise<void> {
    // One at a time, so a daemon that connected during a sweep is still covered by the next.
    const run: Promise<void> = (this.sweeping ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.sweepNow(daemonId))
      .finally(() => {
        this.lastSweepAt = this.options.now().getTime();
        if (this.sweeping === run) this.sweeping = undefined;
      });
    this.sweeping = run;
    return run;
  }

  sweepIfDue(): void {
    if (this.sweeping !== undefined) return;
    if (this.options.now().getTime() - this.lastSweepAt < SWEEP_INTERVAL_MS) return;
    this.lastSweepAt = this.options.now().getTime();
    void this.sweep().catch((error: unknown) =>
      this.options.report(error, "workflow.worktree.sweep"),
    );
  }

  async stop(): Promise<void> {
    await this.sweeping;
  }

  private async sweepNow(daemonId: string | undefined): Promise<void> {
    for (const record of await this.options.database.runWorkspaces.listEnded(daemonId)) {
      await this.settle(record);
    }
  }

  private async settle(record: RunWorkspace): Promise<void> {
    const { database } = this.options;
    try {
      const run = await database.findTriggerRunById(record.triggerRunId);
      if (run?.outcome === "accepted" && (await this.options.keeps(run))) {
        await database.runWorkspaces.setKept(record.triggerRunId, this.options.now());
        return;
      }
      const workspaces = this.options.connection(record.daemonId)?.workspaces;
      if (workspaces === undefined || (await this.agentsBeingArchived(record))) return;
      if (await this.remove(workspaces, record)) {
        await database.runWorkspaces.setArchived(record.triggerRunId, this.options.now());
      }
    } catch (error) {
      this.options.report(error, "workflow.worktree.remove", {
        triggerRunId: record.triggerRunId,
      });
    }
  }

  private async remove(workspaces: WorkspaceConnection, record: RunWorkspace): Promise<boolean> {
    if (hasPath(record)) {
      await workspaces.removeWorktree(record.path, record.repository);
      return true;
    }
    // No reply ever named a directory, so ask by the id Hub chose. A create the daemon is still
    // working on is not found yet, which is why a young record is asked about again.
    if ((await workspaces.archive(record.workspaceId)) === "archived") return true;
    return this.options.now().getTime() - record.createdAt.getTime() > SETUP_LIMIT_MS;
  }

  /**
   * True while an agent of the run has only just asked to be archived. The removal would archive
   * it too, but the archive of its own goes first when it can.
   */
  private async agentsBeingArchived(record: RunWorkspace): Promise<boolean> {
    const { database } = this.options;
    const since = this.options.now().getTime() - ARCHIVE_WAIT_MS;
    const steps = await database.listWorkflowStepRunsForTriggerRun(record.triggerRunId);
    const stepRunIds = new Set(steps.map((step) => step.id));
    const pending = await database.findPendingHubActions(undefined, { kind: "ordinary" });
    return pending.some(
      ({ workflowStepRunId, completedAt }) =>
        workflowStepRunId !== null &&
        stepRunIds.has(workflowStepRunId) &&
        completedAt !== null &&
        completedAt.getTime() >= since,
    );
  }

  /** The worktree once its setup is done, `deferred` while it is not. */
  private async provision(record: RunWorkspace): Promise<RunWorktree | "deferred"> {
    const connection = this.options.connection(record.daemonId);
    const { workspaces } = connection ?? {};
    if (workspaces === undefined) return "deferred";
    requirePermission(connection?.permissions, "workspace.manage");
    requirePermission(connection?.permissions, "workspace.read");
    const path = record.path ?? (await this.create(workspaces, record));
    const setup = await workspaces.setupStatus(record.workspaceId);
    if (setup.status === "running") return this.stillSettingUp(record);
    if (setup.status !== "completed") throw new Error(setupFailure(setup.status, setup.error));
    const readyAt = this.options.now();
    await this.options.database.runWorkspaces.setReady(record.triggerRunId, readyAt);
    return { ...record, path, readyAt };
  }

  private async create(workspaces: WorkspaceConnection, record: RunWorkspace): Promise<string> {
    try {
      const created = await workspaces.createWorktree({
        workspaceId: record.workspaceId,
        idempotencyKey: record.triggerRunId,
        repository: record.repository,
        base: record.base,
        branch: record.branch,
      });
      await this.options.database.runWorkspaces.setPath(record.triggerRunId, created.path);
      return created.path;
    } catch (error) {
      if (!(error instanceof DaemonWorkspaceError)) throw error;
      throw new Error(`the daemon could not create it: ${error.message}`, { cause: error });
    }
  }

  private stillSettingUp(record: RunWorkspace): "deferred" {
    if (this.options.now().getTime() - record.createdAt.getTime() < SETUP_LIMIT_MS) {
      return "deferred";
    }
    throw new Error(
      `Worktree setup did not finish within ${String(SETUP_LIMIT_MS / 60_000)} minutes`,
    );
  }

  /** The step stays pending and its wakeup comes back after a pause. */
  private async hold(record: RunWorkspace, wakeup: WorkflowWakeupRecord): Promise<"deferred"> {
    const now = this.options.now();
    const database: HeldWakeups = this.options.database;
    await database.releaseWorkflowWakeup(
      record.triggerRunId,
      now,
      wakeup.leaseExpiresAt,
      new Date(now.getTime() + RETRY_MS),
    );
    return "deferred";
  }
}

function hasPath(record: RunWorkspace): record is RunWorktree {
  return record.path !== undefined;
}

/** Derived from the run, so asking again after a lost reply names the same workspace. */
export function worktreeWorkspaceId(triggerRunId: string): string {
  return `wks_${createHash("sha256").update(triggerRunId).digest("hex").slice(0, 16)}`;
}

function requirePermission(granted: readonly string[] | undefined, permission: string): void {
  if (granted?.includes(permission) === true) return;
  throw new Error(
    `the daemon does not allow Hub to make one. On the daemon host, run ` +
      `\`paseo hub permissions grant ${permission}\`, then run it again.`,
  );
}

function setupFailure(status: "failed" | "blocked" | "unknown", error: string | undefined): string {
  if (status === "unknown") {
    return "Hub could not learn whether its setup finished; the daemon may have restarted";
  }
  return error ?? `Worktree setup ${status}`;
}
