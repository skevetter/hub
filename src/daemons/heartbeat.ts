import { WebSocket } from "ws";

// Proxies such as Cloudflare drop a WebSocket that carries no frames for about 100 seconds, and
// daemons before 0.12.0 send no keepalive of their own. Protocol pings are answered by every
// daemon version without application support.
const DAEMON_PING_INTERVAL_MS = 30_000;
const DAEMON_PONG_TIMEOUT_MS = 90_000;

export function startHeartbeat(socket: WebSocket, onExpired: () => void): () => void {
  if (socket.readyState !== WebSocket.OPEN) return () => undefined;
  const pings = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) socket.ping();
  }, DAEMON_PING_INTERVAL_MS);
  const deadline = setTimeout(() => {
    clearInterval(pings);
    if (socket.readyState !== WebSocket.OPEN) return;
    onExpired();
    socket.terminate();
  }, DAEMON_PONG_TIMEOUT_MS);
  pings.unref?.();
  deadline.unref?.();
  const pong = () => deadline.refresh();
  socket.on("pong", pong);
  return () => {
    clearInterval(pings);
    clearTimeout(deadline);
    socket.off("pong", pong);
  };
}
