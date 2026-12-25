import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DaemonResponseLostError } from "./protocol.js";

const EnvelopeSchema = z.object({
  type: z.literal("session"),
  message: z.object({
    type: z.string(),
    payload: z.record(z.string(), z.unknown()),
  }),
});
const DEFAULT_TIMEOUT_MS = 30_000;

export interface SessionRequestOptions {
  /** The message types that answer these requests, besides `rpc_error`. */
  responseTypes: ReadonlySet<string>;
  /** Turns an `rpc_error` payload into the error a request rejects with. */
  rpcError: (payload: Record<string, unknown>) => Error;
  sendFrame: (frame: string) => void;
  newRequestId?: () => string;
}

/** Requests over a daemon's session socket, matched to their answers by request id. */
export class SessionRequests {
  private readonly pending = new Map<
    string,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();

  constructor(private readonly options: SessionRequestOptions) {}

  /** Returns true when the frame answers one of this client's requests. */
  receive(value: unknown): boolean {
    const envelope = EnvelopeSchema.safeParse(value);
    if (!envelope.success) return false;
    const { type, payload } = envelope.data.message;
    const requestId = payload["requestId"];
    const pending = typeof requestId === "string" ? this.pending.get(requestId) : undefined;
    if (pending === undefined) return false;
    if (type === "rpc_error") {
      pending.reject(this.options.rpcError(payload));
      return true;
    }
    if (!this.options.responseTypes.has(type)) return false;
    pending.resolve(payload);
    return true;
  }

  close(): void {
    for (const pending of this.pending.values()) pending.reject(new DaemonResponseLostError());
    this.pending.clear();
  }

  send(message: Record<string, unknown>): void {
    this.options.sendFrame(JSON.stringify({ type: "session", message }));
  }

  async request(
    message: Record<string, unknown>,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    const requestId = (this.options.newRequestId ?? randomUUID)();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        this.pending.set(requestId, { resolve, reject });
        timeout = setTimeout(() => reject(new DaemonResponseLostError()), timeoutMs);
        this.send({ ...message, requestId });
      });
    } finally {
      clearTimeout(timeout);
      this.pending.delete(requestId);
    }
  }
}

/** True when one of a socket's request clients took the frame. */
export function takenByClient(
  clients: readonly { receive(value: unknown): boolean }[],
  value: unknown,
): boolean {
  return clients.some((client) => client.receive(value));
}

/** Fails what is still unanswered on a socket which is gone. */
export function closeClients(
  socket: { terminals: { close(): void }; workspaces: { close(): void } } | undefined,
): void {
  socket?.terminals.close();
  socket?.workspaces.close();
}

/** What a run needs of a socket to be given its own worktree. */
export function worktreeAccess<Workspaces>(socket: {
  workspaces: Workspaces;
  daemon: { permissions: readonly string[] };
}) {
  return { workspaces: socket.workspaces, permissions: socket.daemon.permissions };
}
