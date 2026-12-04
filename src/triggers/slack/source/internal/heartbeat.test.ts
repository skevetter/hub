import type { WebSocket } from "ws";
import { afterEach, expect, it, vi } from "vitest";
import { startSlackSocketFixture } from "../../../../test-utils/slack-socket-fixture.js";
import { openSlackSocket } from "./connection.js";
import { monitorSlackSocket } from "./heartbeat.js";

afterEach(() => {
  vi.useRealTimers();
});

async function withSocket(run: (socket: WebSocket) => void): Promise<void> {
  const fixture = await startSlackSocketFixture();
  try {
    const connection = await openSlackSocket({ appToken: "test-token", apiUrl: fixture.openUrl });
    try {
      run(connection.socket);
    } finally {
      vi.useRealTimers();
      await connection.close(250, "test");
    }
  } finally {
    await fixture.close();
  }
}

it("pings until a pong is missed and cleans up on close", async () => {
  await withSocket(checkHeartbeat);
});

function checkHeartbeat(socket: WebSocket): void {
  vi.useFakeTimers();
  const ping = vi.spyOn(socket, "ping").mockImplementation(() => undefined);
  const terminate = vi.spyOn(socket, "terminate").mockImplementation(() => undefined);
  monitorSlackSocket(socket, 100);
  vi.advanceTimersByTime(100);
  expect(ping).toHaveBeenCalledTimes(1);
  socket.emit("pong");
  vi.advanceTimersByTime(100);
  expect(ping).toHaveBeenCalledTimes(2);
  expect(terminate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(100);
  expect(terminate).toHaveBeenCalledOnce();
  socket.emit("close");
  expect(socket.listenerCount("pong")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
}

it("terminates when ping throws", async () => {
  await withSocket(checkFailedPing);
});

function checkFailedPing(socket: WebSocket): void {
  vi.useFakeTimers();
  vi.spyOn(socket, "ping").mockImplementation(() => {
    throw new Error("ping failed");
  });
  const terminate = vi.spyOn(socket, "terminate").mockImplementation(() => undefined);
  monitorSlackSocket(socket, 100);
  vi.advanceTimersByTime(100);
  expect(terminate).toHaveBeenCalledOnce();
  socket.emit("close");
}
