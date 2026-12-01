import { WebSocket } from "ws";
import { afterEach, expect, it, vi } from "vitest";
import { monitorSlackSocket } from "./heartbeat.js";

afterEach(() => {
  vi.useRealTimers();
});

it("pings until a pong is missed and cleans up on close", () => {
  vi.useFakeTimers();
  const socket = new WebSocket(null);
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
});

it("terminates when ping throws", () => {
  vi.useFakeTimers();
  const socket = new WebSocket(null);
  vi.spyOn(socket, "ping").mockImplementation(() => {
    throw new Error("ping failed");
  });
  const terminate = vi.spyOn(socket, "terminate").mockImplementation(() => undefined);
  monitorSlackSocket(socket, 100);
  vi.advanceTimersByTime(100);
  expect(terminate).toHaveBeenCalledOnce();
  socket.emit("close");
});
