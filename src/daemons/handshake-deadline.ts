import { WebSocket } from "ws";

// A real daemon answers the hello within a second or two. The ping heartbeat cannot catch a
// socket that answers pings but never sends its server info.
export const DAEMON_HANDSHAKE_DEADLINE_MS = 30_000;
export const HANDSHAKE_CLOSE_CAUSE = "handshake timeout";

export function startHandshakeDeadline(socket: WebSocket, onExpired: () => void): () => void {
  if (socket.readyState !== WebSocket.OPEN) return () => undefined;
  const timer = setTimeout(() => {
    if (socket.readyState === WebSocket.OPEN) onExpired();
  }, DAEMON_HANDSHAKE_DEADLINE_MS);
  timer.unref?.();
  return () => clearTimeout(timer);
}
