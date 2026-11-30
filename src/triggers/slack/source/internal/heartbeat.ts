import type { WebSocket } from "ws";

export const DEFAULT_SLACK_HEARTBEAT_MS = 30_000;

/** A half-open socket never closes on its own, so end it when a ping goes unanswered. */
export function monitorSlackSocket(socket: WebSocket, heartbeatMs: number): void {
  let awaitingPong = false;
  const onPong = () => {
    awaitingPong = false;
  };
  socket.on("pong", onPong);
  const timer = setInterval(() => {
    if (awaitingPong) {
      socket.terminate();
      return;
    }
    awaitingPong = true;
    try {
      socket.ping();
    } catch {
      socket.terminate();
    }
  }, heartbeatMs);
  timer.unref();
  socket.once("close", () => {
    clearInterval(timer);
    socket.off("pong", onPong);
  });
}
