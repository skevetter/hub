import { z } from "zod";
import { SessionRequests } from "./session-requests.js";

export interface CreateWorktree {
  workspaceId: string;
  /** Repeating a request with the same key returns the workspace it already made. */
  idempotencyKey: string;
  repository: string;
  base: string;
  branch: string;
}

export interface WorktreeWorkspace {
  workspaceId: string;
  path: string;
}

export interface SetupState {
  /** `unknown` when the daemon holds no setup record, as after it restarts. */
  status: "running" | "completed" | "failed" | "blocked" | "unknown";
  error?: string | undefined;
}

/** The daemon's workspace requests Hub uses for a run's worktree. */
export interface WorkspaceConnection {
  createWorktree(request: CreateWorktree): Promise<WorktreeWorkspace>;
  setupStatus(workspaceId: string): Promise<SetupState>;
  /** Archives every workspace on the worktree and removes its directory. */
  removeWorktree(path: string, repository: string): Promise<void>;
  /** Archives one workspace by id. `not_found` when the daemon has no such workspace. */
  archive(workspaceId: string): Promise<"archived" | "not_found">;
}

/** The daemon answered and refused. A lost answer is a `DaemonResponseLostError` instead. */
export class DaemonWorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonWorkspaceError";
  }
}

const CreateResponseSchema = z.object({
  workspace: z
    .object({ id: z.string(), workspaceDirectory: z.string(), workspaceKind: z.string() })
    .nullable(),
  error: z.string().nullable(),
});
const SetupResponseSchema = z.object({
  snapshot: z
    .object({
      status: z.enum(["running", "completed", "failed", "blocked"]),
      error: z.string().nullish(),
    })
    .nullable(),
});
const RemoveResponseSchema = z.object({
  success: z.boolean(),
  error: z.object({ message: z.string() }).nullish(),
});
const ArchiveResponseSchema = z.object({ error: z.string().nullish() });

const RESPONSE_TYPES = new Set([
  "workspace.create.response",
  "workspace_setup_status_response",
  "paseo_worktree_archive_response",
  "archive_workspace_response",
]);
/** `git worktree add` on a large repository takes a while. */
const CREATE_TIMEOUT_MS = 120_000;
const NOT_FOUND = /workspace (was )?not found/iu;

export class DaemonWorkspaces implements WorkspaceConnection {
  private readonly requests: SessionRequests;

  constructor(sendFrame: (frame: string) => void, newRequestId?: () => string) {
    this.requests = new SessionRequests({
      sendFrame,
      responseTypes: RESPONSE_TYPES,
      rpcError: (payload) => new DaemonWorkspaceError(String(payload["error"])),
      ...(newRequestId === undefined ? {} : { newRequestId }),
    });
  }

  receive(value: unknown): boolean {
    return this.requests.receive(value);
  }

  close(): void {
    this.requests.close();
  }

  async createWorktree(request: CreateWorktree): Promise<WorktreeWorkspace> {
    const { workspace, error } = CreateResponseSchema.parse(
      await this.requests.request(
        {
          type: "workspace.create.request",
          workspaceId: request.workspaceId,
          idempotencyKey: request.idempotencyKey,
          source: {
            kind: "worktree",
            cwd: request.repository,
            action: "branch-off",
            baseBranch: request.base,
            branchName: request.branch,
          },
        },
        CREATE_TIMEOUT_MS,
      ),
    );
    if (error !== null || workspace === null) {
      throw new DaemonWorkspaceError(error ?? "The daemon did not create a workspace");
    }
    // Hub removes this directory later, so it must be one the daemon made for it.
    if (workspace.workspaceKind !== "worktree" || workspace.id !== request.workspaceId) {
      throw new DaemonWorkspaceError("The daemon did not create a worktree");
    }
    return { workspaceId: workspace.id, path: workspace.workspaceDirectory };
  }

  async setupStatus(workspaceId: string): Promise<SetupState> {
    const { snapshot } = SetupResponseSchema.parse(
      await this.requests.request({ type: "workspace_setup_status_request", workspaceId }),
    );
    if (snapshot === null) return { status: "unknown" };
    return { status: snapshot.status, error: snapshot.error ?? undefined };
  }

  async removeWorktree(path: string, repository: string): Promise<void> {
    const { success, error } = RemoveResponseSchema.parse(
      await this.requests.request({
        type: "paseo_worktree_archive_request",
        worktreePath: path,
        repoRoot: repository,
        scope: "worktree",
        force: true,
      }),
    );
    if (!success) {
      throw new DaemonWorkspaceError(error?.message ?? "The daemon did not remove the worktree");
    }
  }

  async archive(workspaceId: string): Promise<"archived" | "not_found"> {
    const { error } = ArchiveResponseSchema.parse(
      await this.requests.request({ type: "archive_workspace_request", workspaceId }),
    );
    if (error === null || error === undefined) return "archived";
    if (NOT_FOUND.test(error)) return "not_found";
    throw new DaemonWorkspaceError(error);
  }
}
