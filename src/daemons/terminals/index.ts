import { z } from "zod";
import { SessionRequests } from "../session-requests.js";

export interface TerminalInfo {
  id: string;
  name: string;
  cwd: string;
  workspaceId?: string | undefined;
}

export interface CreateTerminalOptions {
  cwd: string;
  /** The workspace the terminal belongs to; without it the daemon picks one open on `cwd`. */
  workspaceId?: string | undefined;
  name: string;
  command: string;
  args: readonly string[];
  size: { rows: number; cols: number };
}

export interface TerminalCapture {
  lines: readonly string[];
  totalLines: number;
}

/** What Hub needs from a daemon's terminal channel. The wire never reports an exit code. */
export interface TerminalConnection {
  create(options: CreateTerminalOptions, timeoutMs?: number): Promise<TerminalInfo>;
  /** Lists a workspace's terminals by its id when known, else by directory. */
  list(scope: { cwd: string; workspaceId?: string | undefined }): Promise<readonly TerminalInfo[]>;
  /** A negative `start` counts from the end of the scrollback. */
  capture(terminalId: string, start: number): Promise<TerminalCapture>;
  /** Types into the terminal. The daemon does not answer, so only a refusal to send throws. */
  input(terminalId: string, data: string): void;
  /** False when the daemon reports nothing was stopped, as for a terminal that already ended. */
  kill(terminalId: string): Promise<boolean>;
}

export type DaemonTerminalErrorCode = "permission_denied" | "no_workspace" | "request_failed";

export class DaemonTerminalError extends Error {
  constructor(
    readonly code: DaemonTerminalErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DaemonTerminalError";
  }
}

const TerminalInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  cwd: z.string(),
  workspaceId: z.string().optional(),
});
const CreateResponseSchema = z.object({
  terminal: TerminalInfoSchema.nullable(),
  error: z.string().nullable(),
});
const ListResponseSchema = z.object({
  terminals: z.array(TerminalInfoSchema.partial({ cwd: true })),
});
const KillResponseSchema = z.object({ success: z.boolean() });
const CaptureResponseSchema = z.object({
  lines: z.array(z.string()),
  totalLines: z.number(),
});

const RESPONSE_TYPES = new Set([
  "create_terminal_response",
  "list_terminals_response",
  "capture_terminal_response",
  "kill_terminal_response",
]);
const DENIED_ERROR = /permission|not allowed|denied|forbidden|unauthori[sz]ed/iu;
const NO_WORKSPACE_ERROR = /workspaceId is required|no workspace|workspace (was )?not found/iu;

/**
 * The daemon's ordinary terminal requests. It knows nothing about scripts: the wrapper protocol
 * that turns a terminal into a script run lives in `script.ts`.
 */
export class DaemonTerminals implements TerminalConnection {
  private readonly requests: SessionRequests;

  constructor(sendFrame: (frame: string) => void, newRequestId?: () => string) {
    this.requests = new SessionRequests({
      sendFrame,
      responseTypes: RESPONSE_TYPES,
      rpcError,
      ...(newRequestId === undefined ? {} : { newRequestId }),
    });
  }

  /** Returns true when the frame answers one of this client's requests. */
  receive(value: unknown): boolean {
    return this.requests.receive(value);
  }

  close(): void {
    this.requests.close();
  }

  async create(options: CreateTerminalOptions, timeoutMs?: number): Promise<TerminalInfo> {
    const response = CreateResponseSchema.parse(
      await this.requests.request(
        {
          type: "create_terminal_request",
          cwd: options.cwd,
          ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
          name: options.name,
          command: options.command,
          args: [...options.args],
          size: options.size,
        },
        timeoutMs,
      ),
    );
    if (response.error !== null || response.terminal === null) {
      throw refusal(response.error ?? "The daemon did not create a terminal");
    }
    return response.terminal;
  }

  async list(scope: {
    cwd: string;
    workspaceId?: string | undefined;
  }): Promise<readonly TerminalInfo[]> {
    const { cwd, workspaceId } = scope;
    const response = ListResponseSchema.parse(
      await this.requests.request({
        type: "list_terminals_request",
        ...(workspaceId === undefined ? { cwd } : { workspaceId }),
      }),
    );
    return response.terminals.flatMap((terminal) =>
      terminal.id === undefined || terminal.name === undefined
        ? []
        : [{ ...terminal, id: terminal.id, name: terminal.name, cwd: terminal.cwd ?? cwd }],
    );
  }

  async capture(terminalId: string, start: number): Promise<TerminalCapture> {
    const response = CaptureResponseSchema.parse(
      await this.requests.request({
        type: "capture_terminal_request",
        terminalId,
        start,
        stripAnsi: true,
      }),
    );
    return { lines: response.lines, totalLines: response.totalLines };
  }

  input(terminalId: string, data: string): void {
    this.requests.send({
      type: "terminal_input",
      terminalId,
      message: { type: "input", data },
    });
  }

  async kill(terminalId: string): Promise<boolean> {
    const response = KillResponseSchema.parse(
      await this.requests.request({ type: "kill_terminal_request", terminalId }),
    );
    return response.success;
  }
}

function rpcError(payload: Record<string, unknown>): DaemonTerminalError {
  const message = typeof payload["error"] === "string" ? payload["error"] : "Daemon request failed";
  const code = typeof payload["code"] === "string" ? payload["code"] : undefined;
  if (code === "access_denied" || DENIED_ERROR.test(message)) {
    return new DaemonTerminalError("permission_denied", message);
  }
  return refusal(message);
}

function refusal(message: string): DaemonTerminalError {
  return new DaemonTerminalError(
    NO_WORKSPACE_ERROR.test(message) ? "no_workspace" : "request_failed",
    message,
  );
}
