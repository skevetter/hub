import { z } from "zod";
import { DaemonWorkspaces, type SetupState } from "../workspaces.js";

const FrameSchema = z.object({ message: z.record(z.string(), z.unknown()) });

export interface FakeWorktree {
  workspaceId: string;
  path: string;
}

/** The workspace half of a daemon: worktrees by workspace id, and their setup state. */
export class FakeWorkspaceDaemon {
  readonly requests: Record<string, unknown>[] = [];
  /** Directories which exist on the daemon, by workspace id. */
  readonly worktrees = new Map<string, FakeWorktree>();
  /** Request types never answered, as when a response is lost after the daemon acted on it. */
  readonly silent = new Set<string>();
  setup: SetupState = { status: "completed" };
  createError: string | undefined;
  removeError: string | undefined;
  readonly client: DaemonWorkspaces;
  private readonly keys = new Map<string, FakeWorktree>();
  private requestCount = 0;

  constructor() {
    this.client = new DaemonWorkspaces(
      (frame) => this.handle(frame),
      () => `workspace-request-${String(++this.requestCount)}`,
    );
  }

  sent(type: string): Record<string, unknown>[] {
    return this.requests.filter((request) => request["type"] === type);
  }

  private handle(frame: string): void {
    const { message } = FrameSchema.parse(JSON.parse(frame));
    this.requests.push(message);
    const answer = this.answer(message);
    if (this.silent.has(String(message["type"]))) {
      // A lost reply fails the request at once, as a dropped socket does.
      queueMicrotask(() => this.client.close());
      return;
    }
    queueMicrotask(() => {
      this.client.receive({
        type: "session",
        message: {
          type: answer.type,
          payload: { requestId: message["requestId"], ...answer.payload },
        },
      });
    });
  }

  private answer(message: Record<string, unknown>) {
    switch (message["type"]) {
      case "workspace.create.request":
        return { type: "workspace.create.response", payload: this.create(message) };
      case "workspace_setup_status_request":
        return {
          type: "workspace_setup_status_response",
          payload: {
            snapshot:
              this.setup.status === "unknown"
                ? null
                : { status: this.setup.status, error: this.setup.error ?? null },
          },
        };
      case "paseo_worktree_archive_request":
        return { type: "paseo_worktree_archive_response", payload: this.remove(message) };
      default:
        return { type: "archive_workspace_response", payload: this.archive(message) };
    }
  }

  private create(message: Record<string, unknown>) {
    if (this.createError !== undefined) return { workspace: null, error: this.createError };
    const key = String(message["idempotencyKey"]);
    const workspaceId = String(message["workspaceId"]);
    const made = this.keys.get(key) ?? { workspaceId, path: `/daemon/worktrees/${workspaceId}` };
    if (!this.keys.has(key)) this.worktrees.set(made.workspaceId, made);
    this.keys.set(key, made);
    if (!this.worktrees.has(made.workspaceId)) {
      return { workspace: null, error: `Directory not found: ${made.path}` };
    }
    return {
      workspace: { id: made.workspaceId, workspaceDirectory: made.path, workspaceKind: "worktree" },
      error: null,
    };
  }

  private remove(message: Record<string, unknown>) {
    if (this.removeError !== undefined) {
      return { success: false, error: { message: this.removeError } };
    }
    for (const worktree of this.worktrees.values()) {
      if (worktree.path === message["worktreePath"]) this.worktrees.delete(worktree.workspaceId);
    }
    return { success: true, error: null };
  }

  private archive(message: Record<string, unknown>) {
    const workspaceId = String(message["workspaceId"]);
    if (!this.worktrees.delete(workspaceId)) {
      return { error: `Workspace not found: ${workspaceId}` };
    }
    return { error: null };
  }
}
