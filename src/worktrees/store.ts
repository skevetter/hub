import type { DatabaseRuntime, QueryRow } from "../db/runtime/index.js";

export interface RunWorkspaceRequest {
  triggerRunId: string;
  organizationId: string;
  daemonId: string;
  workspaceId: string;
  repository: string;
  base: string;
  branch: string;
  createdAt: Date;
}

export interface RunWorkspace extends RunWorkspaceRequest {
  path: string | undefined;
  readyAt: Date | undefined;
  keptAt: Date | undefined;
  archivedAt: Date | undefined;
}

export interface RunWorkspaceStore {
  find(triggerRunId: string): Promise<RunWorkspace | undefined>;
  /** Records what is about to be asked for. A run that already has a record keeps it. */
  claim(request: RunWorkspaceRequest): Promise<RunWorkspace>;
  setPath(triggerRunId: string, path: string): Promise<void>;
  setReady(triggerRunId: string, at: Date): Promise<void>;
  setKept(triggerRunId: string, at: Date): Promise<void>;
  setArchived(triggerRunId: string, at: Date): Promise<void>;
  /** Workspaces neither archived nor kept whose run is over. */
  listEnded(daemonId?: string): Promise<RunWorkspace[]>;
}

interface Row extends QueryRow {
  trigger_run_id: string;
  organization_id: string;
  daemon_id: string;
  workspace_id: string;
  repository: string;
  base: string;
  branch: string;
  path: string | null;
  created_at: Date;
  ready_at: Date | null;
  kept_at: Date | null;
  archived_at: Date | null;
}

function workspace(row: Row): RunWorkspace {
  return {
    triggerRunId: row.trigger_run_id,
    organizationId: row.organization_id,
    daemonId: row.daemon_id,
    workspaceId: row.workspace_id,
    repository: row.repository,
    base: row.base,
    branch: row.branch,
    path: row.path ?? undefined,
    createdAt: row.created_at,
    readyAt: row.ready_at ?? undefined,
    keptAt: row.kept_at ?? undefined,
    archivedAt: row.archived_at ?? undefined,
  };
}

export class RunWorkspaceRepository implements RunWorkspaceStore {
  constructor(private readonly pool: DatabaseRuntime) {}

  async find(triggerRunId: string): Promise<RunWorkspace | undefined> {
    const result = await this.pool.query<Row>(
      "select * from run_workspaces where trigger_run_id = $1",
      [triggerRunId],
    );
    return result.rows[0] === undefined ? undefined : workspace(result.rows[0]);
  }

  async claim(request: RunWorkspaceRequest): Promise<RunWorkspace> {
    await this.pool.query(
      `insert into run_workspaces (trigger_run_id, organization_id, daemon_id, workspace_id,
         repository, base, branch, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (trigger_run_id) do nothing`,
      [
        request.triggerRunId,
        request.organizationId,
        request.daemonId,
        request.workspaceId,
        request.repository,
        request.base,
        request.branch,
        request.createdAt,
      ],
    );
    const claimed = await this.find(request.triggerRunId);
    if (claimed === undefined) throw new Error("the run workspace was not recorded");
    return claimed;
  }

  setPath(triggerRunId: string, path: string): Promise<void> {
    return this.set(triggerRunId, "path", path);
  }

  setReady(triggerRunId: string, at: Date): Promise<void> {
    return this.set(triggerRunId, "ready_at", at);
  }

  setKept(triggerRunId: string, at: Date): Promise<void> {
    return this.set(triggerRunId, "kept_at", at);
  }

  setArchived(triggerRunId: string, at: Date): Promise<void> {
    return this.set(triggerRunId, "archived_at", at);
  }

  async listEnded(daemonId?: string): Promise<RunWorkspace[]> {
    const result = await this.pool.query<Row>(
      `select w.* from run_workspaces w join trigger_runs r on r.id = w.trigger_run_id
       where w.archived_at is null and w.kept_at is null and r.status <> 'running'
         and ($1::text is null or w.daemon_id::text = $1::text)
       order by w.created_at`,
      [daemonId ?? null],
    );
    return result.rows.map(workspace);
  }

  private async set(triggerRunId: string, column: string, value: string | Date): Promise<void> {
    await this.pool.query(`update run_workspaces set ${column} = $2 where trigger_run_id = $1`, [
      triggerRunId,
      value,
    ]);
  }
}
