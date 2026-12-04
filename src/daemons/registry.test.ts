import { z } from "zod";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { DaemonCloseInfo, DaemonRecord, Database } from "../db/types.js";
import { classifyFailure } from "../failures/index.js";
import { HubDaemonHelloSchema } from "../hub/protocol.js";
import { createLogger } from "../logger.js";
import { assertOneFailure, FailureLogStream } from "../test-utils/failure-logs.js";
import { DaemonDisconnectedError } from "./disconnected-error.js";
import { DaemonResponseLostError } from "./protocol.js";
import { ActiveDaemonRegistry, createDaemonUpgradeHandler } from "./registry.js";
import { DaemonRegistryHarness } from "./test-utils/daemon-registry-harness.js";

function rawDataToText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString();
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString();
  return data.toString();
}

describe("daemon socket deadlines", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function unopenedSocket(): WebSocket {
    const socket = z
      .instanceof(WebSocket)
      .parse(Reflect.construct(WebSocket, [null, undefined, { autoPong: true }]));
    vi.spyOn(socket, "send").mockImplementation(() => {});
    return socket;
  }

  function closableSocket(): WebSocket {
    const socket = unopenedSocket();
    vi.spyOn(socket, "close").mockImplementation(() => {
      socket.emit("close", 1001, Buffer.alloc(0));
    });
    return socket;
  }

  function openSocket(options: { closeEmits: boolean }) {
    const socket = unopenedSocket();
    const state = { current: WebSocket.OPEN as number };
    Object.defineProperty(socket, "readyState", { get: () => state.current });
    vi.spyOn(socket, "ping").mockImplementation(() => {});
    vi.spyOn(socket, "terminate").mockImplementation(() => {
      state.current = WebSocket.CLOSED;
    });
    const close = vi.spyOn(socket, "close").mockImplementation(() => {
      if (state.current !== WebSocket.OPEN) return;
      state.current = WebSocket.CLOSING;
      if (options.closeEmits) socket.emit("close", 1001, Buffer.alloc(0));
    });
    return { socket, state, close };
  }

  function setup(closeImmediately: boolean) {
    const now = new Date();
    const daemon: DaemonRecord = {
      id: "shutdown-daemon",
      slug: "shutdown-daemon",
      machineId: "shutdown-machine",
      serverId: "shutdown-server",
      daemonPublicKey: "public-key",
      credentialVerifier: "verifier",
      permissions: ["hub.execute"],
      registeredByApiKeyId: null,
      registeredByCliCredentialId: null,
      status: "active",
      presence: "connected",
      connectedAt: now,
      disconnectedAt: null,
      daemonVersion: null,
      lastCloseCode: null,
      lastCloseReason: null,
      lastSeenAt: now,
      createdAt: now,
    };
    const stream = new FailureLogStream();
    const setDaemonPresence = vi.fn<Database["setDaemonPresence"]>(async () => undefined);
    const setDaemonVersion = vi.fn(
      async (_id: string, _version: string | null): Promise<void> => undefined,
    );
    const recordDaemonClose = vi.fn<Database["recordDaemonClose"]>(async () => undefined);
    const registry = new ActiveDaemonRegistry(
      {
        touchDaemon: async () => undefined,
        setDaemonVersion,
        setDaemonPresence,
        recordDaemonClose,
      },
      undefined,
      createLogger(stream),
    );
    const socket = unopenedSocket();
    const close = vi.spyOn(socket, "close").mockImplementation(() => {
      if (closeImmediately) socket.emit("close", 1001, Buffer.alloc(0));
    });
    const terminate = vi.spyOn(socket, "terminate").mockImplementation(() => {
      setTimeout(() => socket.emit("close", 1006, Buffer.alloc(0)), 1);
    });
    registry.accept(daemon, socket);
    return {
      registry,
      daemon,
      socket,
      close,
      terminate,
      stream,
      setDaemonPresence,
      setDaemonVersion,
      recordDaemonClose,
    };
  }

  it("writes the version once per connection and clears it when a legacy socket replaces it", async () => {
    const { registry, daemon, socket, setDaemonVersion } = setup(true);
    const frame = Buffer.from(
      JSON.stringify({
        type: "session",
        message: {
          type: "status",
          payload: {
            status: "server_info",
            serverId: daemon.serverId,
            permissions: daemon.permissions,
            version: "0.18.1",
          },
        },
      }),
    );
    socket.emit("message", frame);
    socket.emit("message", frame);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(setDaemonVersion.mock.calls, [[daemon.id, "0.18.1"]]);

    const legacy = unopenedSocket();
    vi.spyOn(legacy, "close").mockImplementation(() => {
      legacy.emit("close", 1001, Buffer.alloc(0));
    });
    registry.accept(daemon, legacy, "legacy");
    socket.emit("message", frame);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(setDaemonVersion.mock.calls, [
      [daemon.id, "0.18.1"],
      [daemon.id, null],
    ]);
    await registry.stop();
  });

  it.each([
    { reported: "0.18.1", stored: "0.18.1" },
    { reported: "0.18.1 <script>", stored: null },
    { reported: 18, stored: null },
    { reported: undefined, stored: null },
  ])("stores the daemon version from server_info ($reported)", async (input) => {
    const { registry, daemon, socket, setDaemonVersion } = setup(true);
    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: daemon.serverId,
              permissions: daemon.permissions,
              ...(input.reported === undefined ? {} : { version: input.reported }),
            },
          },
        }),
      ),
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(setDaemonVersion.mock.calls, [[daemon.id, input.stored]]);
    await registry.stop();
  });

  it("records the reason Hub saw, never close-frame text, for the current connection only", async () => {
    const { registry, daemon, socket, setDaemonPresence, recordDaemonClose } = setup(true);
    const current = unopenedSocket();
    registry.accept(daemon, current, "legacy");
    await new Promise((resolve) => setImmediate(resolve));
    const currentId = z.uuid().parse(setDaemonPresence.mock.calls[0]?.[2]);

    socket.emit("close", 1006, Buffer.from("replaced"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(recordDaemonClose.mock.calls.length, 0);

    current.emit("close", 1006, Buffer.from("server shutdown"));
    await registry.stop();
    assert.deepEqual(recordDaemonClose.mock.calls, [
      [daemon.id, currentId, { code: 1006, reason: "peer" }],
    ]);
    const [recordOrder] = recordDaemonClose.mock.invocationCallOrder;
    const offlineOrder = setDaemonPresence.mock.invocationCallOrder[1];
    assert(recordOrder !== undefined && offlineOrder !== undefined && recordOrder < offlineOrder);
  });

  it("fences the close record to the closing socket when an unready replacement drops", async () => {
    const { registry, daemon, setDaemonPresence, recordDaemonClose } = setup(true);
    const ready = closableSocket();
    registry.accept(daemon, ready, "legacy");
    await new Promise((resolve) => setImmediate(resolve));
    const readyId = z.uuid().parse(setDaemonPresence.mock.calls[0]?.[2]);

    const unready = closableSocket();
    registry.accept(daemon, unready);
    unready.emit("close", 1006, Buffer.alloc(0));
    await registry.stop();

    const closingIds = recordDaemonClose.mock.calls.map(([, connectionId]) => connectionId);
    assert.equal(closingIds.length, 1);
    assert.notEqual(closingIds[0], readyId);
    assert.equal(setDaemonPresence.mock.calls.at(-1)?.[1], "offline");
  });

  it("records the reason Hub gave for its own close and still goes offline when storing fails", async () => {
    const { registry, daemon, setDaemonPresence, recordDaemonClose, stream } = setup(true);
    registry.accept(daemon, openSocket({ closeEmits: true }).socket, "legacy");
    await new Promise((resolve) => setImmediate(resolve));
    recordDaemonClose.mockRejectedValueOnce(new Error("close write failed"));

    await registry.stop();

    assert.deepEqual(recordDaemonClose.mock.calls[0]?.[2], {
      code: 1001,
      reason: "server shutdown",
    });
    assert.equal(setDaemonPresence.mock.calls.at(-1)?.[1], "offline");
    assert.deepEqual(
      stream.failures().map((record) => record["operation"]),
      ["daemon.presence.close"],
    );
  });

  describe("offline warning", () => {
    async function persistRevocation(): Promise<boolean> {
      return true;
    }

    async function reportAlreadyRevoked(): Promise<boolean> {
      return false;
    }

    function emitBadFrame(socket: WebSocket): void {
      socket.emit("error", new Error("bad frame"));
    }

    async function failRevocation(): Promise<boolean> {
      throw new Error("revocation not saved");
    }

    function revocationPersisted(done: Promise<boolean>) {
      return () => done;
    }

    function connectedWriteCount(write: { mock: { calls: unknown[][] } }): number {
      let count = 0;
      for (const call of write.mock.calls) if (call[1] === "connected") count += 1;
      return count;
    }

    function offlineWarnings(stream: FailureLogStream) {
      return stream
        .records()
        .filter((record) => record["operation"] === "daemon.offline.prolonged");
    }

    it("warns once per offline period, even after failed reconnects", async () => {
      vi.useFakeTimers();
      const { registry, daemon, socket, stream } = setup(true);
      socket.emit("close", 1006, Buffer.alloc(0));
      await vi.advanceTimersByTimeAsync(599_999);
      assert.equal(offlineWarnings(stream).length, 0);
      await vi.advanceTimersByTimeAsync(1);
      const [warning] = offlineWarnings(stream);
      assert.equal(warning?.["daemonId"], daemon.id);
      assert.equal(warning?.["closeCode"], 1006);
      assert.equal(warning?.["level"], 40);

      const failedReconnect = closableSocket();
      registry.accept(daemon, failedReconnect);
      failedReconnect.emit("close", 1006, Buffer.alloc(0));
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      assert.equal(offlineWarnings(stream).length, 1);

      const recovered = closableSocket();
      registry.accept(daemon, recovered, "legacy");
      await vi.advanceTimersByTimeAsync(0);
      recovered.emit("close", 1001, Buffer.alloc(0));
      await vi.advanceTimersByTimeAsync(600_000);
      assert.equal(offlineWarnings(stream).length, 2);
      await registry.stop();
    });

    it("closes a session socket that never sends server info, then warns once", async () => {
      vi.useFakeTimers();
      const { registry, daemon, stream, recordDaemonClose } = setup(true);
      const { socket, close } = openSocket({ closeEmits: false });
      registry.accept(daemon, socket);
      await vi.advanceTimersByTimeAsync(29_999);
      assert.equal(close.mock.calls.length, 0);
      await vi.advanceTimersByTimeAsync(1);
      assert.deepEqual(close.mock.calls, [[4408, "handshake timeout"]]);

      socket.emit("close", 1006, Buffer.alloc(0));
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(registry.connection(daemon.id), undefined);
      assert.deepEqual(recordDaemonClose.mock.calls.at(-1)?.[2], {
        code: 1006,
        reason: "handshake timeout",
      });
      await vi.advanceTimersByTimeAsync(600_000);
      const [warning] = offlineWarnings(stream);
      assert.equal(warning?.["closeReason"], "handshake timeout");
      assert.equal(offlineWarnings(stream).length, 1);
    });

    it("ignores server info that arrives after the handshake close started", async () => {
      vi.useFakeTimers();
      const { registry, daemon, stream, setDaemonPresence } = setup(true);
      const { socket } = openSocket({ closeEmits: false });
      registry.accept(daemon, socket);
      await vi.advanceTimersByTimeAsync(30_000);
      const connectedWrites = connectedWriteCount(setDaemonPresence);
      const info = {
        type: "status",
        payload: {
          status: "server_info",
          serverId: daemon.serverId,
          permissions: daemon.permissions,
        },
      };
      socket.emit("message", Buffer.from(JSON.stringify({ type: "session", message: info })));
      await vi.advanceTimersByTimeAsync(0);
      assert.deepEqual(registry.dispatchableDaemonIds(), []);
      assert.equal(connectedWriteCount(setDaemonPresence), connectedWrites);
      socket.emit("close", 1006, Buffer.alloc(0));
      await vi.advanceTimersByTimeAsync(600_000);
      assert.equal(offlineWarnings(stream).length, 1);
    });

    it("keeps a session socket that sends server info in time", async () => {
      vi.useFakeTimers();
      const { registry, daemon } = setup(true);
      const { socket, close } = openSocket({ closeEmits: false });
      registry.accept(daemon, socket);
      await vi.advanceTimersByTimeAsync(10_000);
      const info = {
        type: "status",
        payload: {
          status: "server_info",
          serverId: daemon.serverId,
          permissions: daemon.permissions,
        },
      };
      socket.emit("message", Buffer.from(JSON.stringify({ type: "session", message: info })));
      await vi.advanceTimersByTimeAsync(60_000);
      assert.equal(close.mock.calls.length, 0);
      assert.notEqual(registry.connection(daemon.id), undefined);
    });

    it("does not apply the handshake deadline to a legacy socket", async () => {
      vi.useFakeTimers();
      const { registry, daemon } = setup(true);
      const { socket, close } = openSocket({ closeEmits: false });
      registry.accept(daemon, socket, "legacy");
      await vi.advanceTimersByTimeAsync(60_000);
      assert.equal(close.mock.calls.length, 0);
    });

    it("does not warn when the daemon connects within ten minutes", async () => {
      vi.useFakeTimers();
      const { registry, daemon, socket, stream } = setup(true);
      socket.emit("close", 1006, Buffer.alloc(0));
      await vi.advanceTimersByTimeAsync(300_000);
      registry.accept(daemon, closableSocket(), "legacy");
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      assert.equal(offlineWarnings(stream).length, 0);
      await registry.stop();
    });

    it("does not warn after an offline or reconnecting daemon is revoked", async () => {
      vi.useFakeTimers();
      const { registry, daemon, socket, stream } = setup(true);
      socket.emit("close", 1006, Buffer.alloc(0));
      await vi.advanceTimersByTimeAsync(300_000);

      const persisted = Promise.withResolvers<boolean>();
      const revoking = registry.revoke(daemon, revocationPersisted(persisted.promise));
      const reconnect = closableSocket();
      registry.accept(daemon, reconnect, "legacy");
      reconnect.emit("close", 1006, Buffer.alloc(0));
      persisted.resolve(true);
      await revoking;
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      assert.equal(offlineWarnings(stream).length, 0);
    });

    it("does not warn when a heartbeat close completes after the daemon was revoked", async () => {
      vi.useFakeTimers();
      const { registry, daemon, stream, recordDaemonClose } = setup(true);
      const { socket } = openSocket({ closeEmits: false });
      registry.accept(daemon, socket, "legacy");
      await vi.advanceTimersByTimeAsync(90_000);
      await registry.revoke(daemon, persistRevocation);
      socket.emit("close", 1006, Buffer.alloc(0));
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      assert.equal(offlineWarnings(stream).length, 0);
      assert.deepEqual(recordDaemonClose.mock.calls.at(-1)?.[2], {
        code: 1006,
        reason: "heartbeat timeout",
      });
    });

    it("does not warn when a Hub close completes after shutdown started", async () => {
      vi.useFakeTimers();
      const { registry, daemon, stream, recordDaemonClose } = setup(true);
      const { socket } = openSocket({ closeEmits: false });
      registry.accept(daemon, socket, "legacy");
      await vi.advanceTimersByTimeAsync(0);
      socket.emit("message", Buffer.from("not json"));
      const stopping = registry.stop();
      socket.emit("close", 1006, Buffer.alloc(0));
      await stopping;
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      assert.equal(offlineWarnings(stream).length, 0);
      assert.deepEqual(recordDaemonClose.mock.calls.at(-1)?.[2], {
        code: 1006,
        reason: "invalid daemon message",
      });
    });

    it("records a shutdown when sockets are destroyed before stop() runs", async () => {
      vi.useFakeTimers();
      const { registry, daemon, stream, recordDaemonClose } = setup(true);
      const { socket } = openSocket({ closeEmits: false });
      registry.accept(daemon, socket, "legacy");
      await vi.advanceTimersByTimeAsync(0);
      registry.beginShutdown();
      socket.emit("close", 1006, Buffer.alloc(0));
      await registry.stop();
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      assert.deepEqual(recordDaemonClose.mock.calls.at(-1)?.[2], {
        code: 1006,
        reason: "server shutdown",
      });
      assert.equal(offlineWarnings(stream).length, 0);
    });

    it("does not blame Hub for a close the peer already started", async () => {
      vi.useFakeTimers();
      const { registry, daemon, stream, recordDaemonClose } = setup(true);
      const { socket, state } = openSocket({ closeEmits: false });
      registry.accept(daemon, socket, "legacy");
      await vi.advanceTimersByTimeAsync(0);
      state.current = WebSocket.CLOSING;
      const stopping = registry.stop();
      socket.emit("close", 1000, Buffer.alloc(0));
      await stopping;
      assert.deepEqual(recordDaemonClose.mock.calls.at(-1)?.[2], { code: 1000, reason: "peer" });
      assert.equal(offlineWarnings(stream).length, 0);
    });

    it("does not warn after a revocation or a Hub shutdown", async () => {
      vi.useFakeTimers();
      const first = setup(true);
      await first.registry.revoke(first.daemon, persistRevocation);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      assert.equal(offlineWarnings(first.stream).length, 0);

      const { registry, daemon, stream } = setup(true);
      registry.accept(daemon, closableSocket(), "legacy");
      await vi.advanceTimersByTimeAsync(0);
      await registry.stop();
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      assert.equal(offlineWarnings(stream).length, 0);
    });

    it("still warns when revoking an offline daemon fails", async () => {
      vi.useFakeTimers();
      const { registry, daemon, socket, stream } = setup(true);
      socket.emit("close", 1006, Buffer.alloc(0));
      await vi.advanceTimersByTimeAsync(300_000);
      await assert.rejects(registry.revoke(daemon, failRevocation), /revocation not saved/u);
      await vi.advanceTimersByTimeAsync(300_000);
      assert.equal(offlineWarnings(stream).length, 1);
      await registry.stop();
    });

    it("warns after a failed revocation when the close finished before it failed", async () => {
      vi.useFakeTimers();
      const { registry, daemon, stream } = setup(true);
      const persisted = Promise.withResolvers<boolean>();
      const revoking = registry.revoke(daemon, revocationPersisted(persisted.promise));
      persisted.reject(new Error("revocation not saved"));
      await assert.rejects(revoking, /revocation not saved/u);
      await vi.advanceTimersByTimeAsync(599_999);
      assert.equal(offlineWarnings(stream).length, 0);
      await vi.advanceTimersByTimeAsync(1);
      assert.equal(offlineWarnings(stream).length, 1);
      await registry.stop();
    });

    it("does not revive a close when a replacement connects before the revocation fails", async () => {
      vi.useFakeTimers();
      const { registry, daemon, stream } = setup(true);
      const persisted = Promise.withResolvers<boolean>();
      const revoking = registry.revoke(daemon, revocationPersisted(persisted.promise));
      registry.accept(daemon, closableSocket(), "legacy");
      await vi.advanceTimersByTimeAsync(0);
      persisted.reject(new Error("revocation not saved"));
      await assert.rejects(revoking, /revocation not saved/u);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      assert.equal(offlineWarnings(stream).length, 0);
      await registry.stop();
    });

    it("keeps shutdown quiet when a pending revocation fails afterwards", async () => {
      vi.useFakeTimers();
      const { registry, daemon, stream } = setup(true);
      const persisted = Promise.withResolvers<boolean>();
      const revoking = registry.revoke(daemon, revocationPersisted(persisted.promise));
      await registry.stop();
      persisted.reject(new Error("revocation not saved"));
      await assert.rejects(revoking, /revocation not saved/u);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      assert.equal(offlineWarnings(stream).length, 0);
    });

    it("warns once when two overlapping revocations both fail", async () => {
      vi.useFakeTimers();
      const { registry, daemon, stream } = setup(true);
      const first = Promise.withResolvers<boolean>();
      const second = Promise.withResolvers<boolean>();
      const one = registry.revoke(daemon, revocationPersisted(first.promise));
      const two = registry.revoke(daemon, revocationPersisted(second.promise));
      first.reject(new Error("revocation not saved"));
      second.reject(new Error("revocation not saved"));
      await assert.rejects(one, /revocation not saved/u);
      await assert.rejects(two, /revocation not saved/u);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      assert.equal(offlineWarnings(stream).length, 1);
      await registry.stop();
    });

    it("does not warn when the revocation reports the daemon already revoked", async () => {
      vi.useFakeTimers();
      const { registry, daemon, stream } = setup(true);
      await registry.revoke(daemon, reportAlreadyRevoked);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      assert.equal(offlineWarnings(stream).length, 0);
    });

    it("keeps an error on a refused socket from crashing the process", async () => {
      const { registry, daemon, stream } = setup(true);
      await registry.revoke(daemon, persistRevocation);
      const late = openSocket({ closeEmits: false });
      registry.accept(daemon, late.socket, "legacy");
      assert.doesNotThrow(emitBadFrame.bind(undefined, late.socket));
      assert.equal(stream.failures().at(-1)?.["operation"], "daemon.socket.error");
    });

    it("refuses a socket admitted after the daemon was revoked", async () => {
      vi.useFakeTimers();
      const { registry, daemon, stream } = setup(true);
      await registry.revoke(daemon, persistRevocation);
      const late = openSocket({ closeEmits: false });
      registry.accept(daemon, late.socket, "legacy");
      assert.equal(registry.connection(daemon.id), undefined);
      assert.equal(late.state.current, WebSocket.CLOSING);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      assert.equal(offlineWarnings(stream).length, 0);
    });

    it("refuses a socket admitted after shutdown started", async () => {
      vi.useFakeTimers();
      const { registry, daemon, stream } = setup(true);
      const draining = openSocket({ closeEmits: false });
      registry.accept(daemon, draining.socket, "legacy");
      await vi.advanceTimersByTimeAsync(0);
      const stopping = registry.stop();
      const late = openSocket({ closeEmits: false });
      registry.accept(registry["active"].get(daemon.id)?.daemon ?? daemon, late.socket, "legacy");
      assert.equal(late.state.current, WebSocket.CLOSING);
      draining.socket.emit("close", 1001, Buffer.alloc(0));
      await stopping;
      assert.equal(registry.connection(daemon.id), undefined);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      assert.equal(offlineWarnings(stream).length, 0);
    });
  });

  it("reports a disconnect once per socket generation and ignores a replaced socket", async () => {
    const { registry, daemon, socket, setDaemonPresence } = setup(true);
    const disconnected = vi.fn<(record: DaemonRecord) => void>();
    const unsubscribe = registry.onDisconnected(disconnected);

    const current = unopenedSocket();
    registry.accept(daemon, current, "legacy");
    socket.emit("close", 4001, Buffer.alloc(0));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(disconnected.mock.calls.length, 0);

    current.emit("close", 1000, Buffer.alloc(0));
    current.emit("close", 1000, Buffer.alloc(0));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(disconnected.mock.calls, [[daemon]]);

    const reconnected = unopenedSocket();
    registry.accept(daemon, reconnected, "legacy");
    reconnected.emit("close", 1000, Buffer.alloc(0));
    await registry.stop();
    assert.deepEqual(disconnected.mock.calls, [[daemon], [daemon]]);
    const firstId = z.uuid().parse(setDaemonPresence.mock.calls[0]?.[2]);
    const secondId = z.uuid().parse(setDaemonPresence.mock.calls[2]?.[2]);
    assert.notEqual(firstId, secondId);
    assert.deepEqual(setDaemonPresence.mock.calls, [
      [daemon.id, "connected", firstId],
      [daemon.id, "offline", firstId],
      [daemon.id, "connected", secondId],
      [daemon.id, "offline", secondId],
    ]);
    unsubscribe();
  });

  it("closes the presence a ready socket left behind when its unready replacement drops", async () => {
    const { registry, daemon, socket, setDaemonPresence } = setup(true);
    const ready = unopenedSocket();
    vi.spyOn(ready, "close").mockImplementation(() => undefined);
    registry.accept(daemon, ready, "legacy");
    await new Promise((resolve) => setImmediate(resolve));
    const readyId = z.uuid().parse(setDaemonPresence.mock.calls[0]?.[2]);

    const unready = unopenedSocket();
    registry.accept(daemon, unready);
    ready.emit("close", 4001, Buffer.alloc(0));
    unready.emit("close", 1006, Buffer.alloc(0));
    await registry.stop();

    assert.deepEqual(setDaemonPresence.mock.calls, [
      [daemon.id, "connected", readyId],
      [daemon.id, "offline", readyId],
    ]);
    socket.emit("close", 1000, Buffer.alloc(0));
  });

  it("writes a replacement's connected presence only after the replaced socket's write lands", async () => {
    const { registry, daemon, setDaemonPresence } = setup(true);
    const firstWrite = Promise.withResolvers<void>();
    setDaemonPresence.mockReturnValueOnce(firstWrite.promise);
    const first = unopenedSocket();
    vi.spyOn(first, "close").mockImplementation(() => undefined);
    registry.accept(daemon, first, "legacy");
    const second = unopenedSocket();
    vi.spyOn(second, "close").mockImplementation(() => undefined);
    registry.accept(daemon, second, "legacy");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(setDaemonPresence.mock.calls.length, 1);

    firstWrite.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      setDaemonPresence.mock.calls.map(([, presence]) => presence),
      ["connected", "connected"],
    );
    second.emit("close", 1000, Buffer.alloc(0));
    await registry.stop();
  });

  it("keeps presence writes in order when a socket closes before its replacement arrives", async () => {
    const { registry, daemon, setDaemonPresence } = setup(true);
    const firstWrite = Promise.withResolvers<void>();
    setDaemonPresence.mockReturnValueOnce(firstWrite.promise);
    const first = unopenedSocket();
    registry.accept(daemon, first, "legacy");
    first.emit("close", 1006, Buffer.alloc(0));
    const second = unopenedSocket();
    vi.spyOn(second, "close").mockImplementation(() => undefined);
    registry.accept(daemon, second, "legacy");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(setDaemonPresence.mock.calls.length, 1);

    firstWrite.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    const firstId = z.uuid().parse(setDaemonPresence.mock.calls[0]?.[2]);
    const secondId = z.uuid().parse(setDaemonPresence.mock.calls[2]?.[2]);
    assert.deepEqual(setDaemonPresence.mock.calls, [
      [daemon.id, "connected", firstId],
      [daemon.id, "offline", firstId],
      [daemon.id, "connected", secondId],
    ]);
    second.emit("close", 1000, Buffer.alloc(0));
    await registry.stop();
  });

  it.each([false, true])(
    "closes the stored id after a failed write acknowledgement (committed: %s)",
    async (committed) => {
      const { registry, daemon, setDaemonPresence } = setup(true);
      const first = unopenedSocket();
      vi.spyOn(first, "close").mockImplementation(() => undefined);
      registry.accept(daemon, first, "legacy");
      await new Promise((resolve) => setImmediate(resolve));
      let rowOwner: string | undefined = z.uuid().parse(setDaemonPresence.mock.calls[0]?.[2]);
      setDaemonPresence.mockImplementationOnce(async (_id, _presence, connectionId) => {
        if (committed) rowOwner = connectionId;
        throw new Error("acknowledgement lost");
      });
      const second = unopenedSocket();
      registry.accept(daemon, second, "legacy");
      await new Promise((resolve) => setImmediate(resolve));
      setDaemonPresence.mockImplementationOnce(async (_id, presence, confirmed, uncertain) => {
        assert.equal(presence, "offline");
        if (rowOwner === confirmed || (rowOwner !== undefined && uncertain?.includes(rowOwner))) {
          rowOwner = undefined;
        }
      });
      second.emit("close", 1000, Buffer.alloc(0));
      await registry.stop();

      assert.equal(rowOwner, undefined);
      assert.equal(setDaemonPresence.mock.calls.length, 3);
    },
  );

  it("does not run connected handlers for a socket that closed before its write settled", async () => {
    const { registry, daemon, setDaemonPresence } = setup(true);
    const write = Promise.withResolvers<void>();
    setDaemonPresence.mockReturnValueOnce(write.promise);
    const handler = vi.fn();
    registry.onConnected(handler);
    const socket = unopenedSocket();
    registry.accept(daemon, socket, "legacy");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(setDaemonPresence.mock.calls.length, 1);
    socket.emit("close", 1006, Buffer.alloc(0));
    write.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    await registry.stop();

    assert.equal(handler.mock.calls.length, 0);
  });

  it("waits for another pending close before surfacing a shutdown write failure", async () => {
    const { registry, daemon, setDaemonPresence } = setup(true);
    const first = unopenedSocket();
    const second = unopenedSocket();
    registry.accept(daemon, first, "legacy");
    registry.accept({ ...daemon, id: "second-daemon" }, second, "legacy");
    await new Promise((resolve) => setImmediate(resolve));
    const pending = Promise.withResolvers<void>();
    const failure = new Error("offline failed");
    setDaemonPresence.mockRejectedValueOnce(failure).mockReturnValueOnce(pending.promise);
    first.emit("close", 1006, Buffer.alloc(0));
    second.emit("close", 1000, Buffer.alloc(0));
    let finished = false;
    const stopping = assert.rejects(registry.stop(), failure).finally(() => {
      finished = true;
    });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(finished, false);
    } finally {
      pending.resolve();
      await stopping;
    }
  });

  it("forgets a failed close once idle and allows a later successful reconnect", async () => {
    const { registry, daemon, setDaemonPresence } = setup(true);
    const first = unopenedSocket();
    registry.accept(daemon, first, "legacy");
    await new Promise((resolve) => setImmediate(resolve));
    setDaemonPresence.mockRejectedValueOnce(new Error("offline failed"));
    first.emit("close", 1006, Buffer.alloc(0));
    await new Promise((resolve) => setImmediate(resolve));
    const unready = unopenedSocket();
    registry.accept(daemon, unready);
    unready.emit("close", 1006, Buffer.alloc(0));
    await registry.stop();
    assert.deepEqual(setDaemonPresence.mock.calls.at(-1), [daemon.id, "offline", undefined]);
    const second = unopenedSocket();
    registry.accept(daemon, second, "legacy");
    await new Promise((resolve) => setImmediate(resolve));
    second.emit("close", 1000, Buffer.alloc(0));
    await registry.stop();
    assert.equal(setDaemonPresence.mock.calls.at(-1)?.[1], "offline");
  });

  it("carries the stored presence id through a chain of unready replacements", async () => {
    const { registry, daemon, setDaemonPresence } = setup(true);
    const ready = unopenedSocket();
    vi.spyOn(ready, "close").mockImplementation(() => undefined);
    registry.accept(daemon, ready, "legacy");
    await new Promise((resolve) => setImmediate(resolve));
    const readyId = z.uuid().parse(setDaemonPresence.mock.calls[0]?.[2]);

    const first = unopenedSocket();
    vi.spyOn(first, "close").mockImplementation(() => undefined);
    registry.accept(daemon, first);
    const second = unopenedSocket();
    registry.accept(daemon, second);
    first.emit("close", 4001, Buffer.alloc(0));
    second.emit("close", 1006, Buffer.alloc(0));
    await registry.stop();

    assert.deepEqual(setDaemonPresence.mock.calls, [
      [daemon.id, "connected", readyId],
      [daemon.id, "offline", readyId],
    ]);
  });

  it("exposes timeline history through the active agent adapter", async () => {
    const { registry, daemon } = setup(true);
    const socket = unopenedSocket();
    registry.accept(daemon, socket, "legacy");
    const connection = registry.connection(daemon.id);
    assert(connection);
    assert.equal(connection.history, connection.agents);
    socket.emit("close", 1000, Buffer.alloc(0));
    await registry.stop();
  });

  it("terminates an unresponsive socket after one second and reports the deadline", async () => {
    vi.useFakeTimers();
    const { registry, socket, close, terminate, stream } = setup(false);
    let stopped = false;
    const stopping = registry.stop().then(() => {
      stopped = true;
      return undefined;
    });
    assert.deepEqual(close.mock.calls, [[1001, "server shutdown"]]);
    await vi.advanceTimersByTimeAsync(999);
    assert.equal(stopped, false);
    assert.equal(terminate.mock.calls.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(stopped, false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    assert.equal(terminate.mock.calls.length, 1);
    assert.equal(vi.getTimerCount(), 0);
    assert.equal(socket.listenerCount("close"), 1);
    assertOneFailure(stream, {
      operation: "daemon.socket.close",
      component: "daemons",
      failureKind: "network",
      canary: "shutdown-never-logged",
    });
  });

  it("waits for offline presence after asynchronous terminated socket close", async () => {
    vi.useFakeTimers();
    const { registry, socket, setDaemonPresence } = setup(false);
    const offlinePresence = Promise.withResolvers<void>();
    setDaemonPresence.mockReturnValue(offlinePresence.promise);
    let stopped = false;
    const stopping = registry.stop().then(() => {
      stopped = true;
      return undefined;
    });

    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(stopped, false);
    assert.equal(setDaemonPresence.mock.calls.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(setDaemonPresence.mock.calls.length, 1);
    assert.equal(stopped, false);

    offlinePresence.resolve();
    await stopping;
    assert.equal(stopped, true);
    assert.equal(vi.getTimerCount(), 0);
    assert.equal(socket.listenerCount("close"), 1);
  });

  it("rejects shutdown if a terminated socket does not close within one second", async () => {
    vi.useFakeTimers();
    const { registry, socket, terminate, setDaemonPresence } = setup(false);
    terminate.mockImplementation(() => {});
    let settled = false;
    const stopping = registry.stop();
    void stopping.then(
      () => {
        settled = true;
        return undefined;
      },
      () => {
        settled = true;
        return undefined;
      },
    );
    const rejected = assert.rejects(stopping, {
      message: "daemon socket did not close after termination",
    });

    await vi.advanceTimersByTimeAsync(1999);
    assert.equal(terminate.mock.calls.length, 1);
    assert.equal(settled, false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    assert.equal(settled, true);
    assert.equal(setDaemonPresence.mock.calls.length, 0);
    assert.equal(vi.getTimerCount(), 0);
    assert.equal(socket.listenerCount("close"), 1);
  });

  it.each(["close", "terminate"] as const)(
    "cleans up shutdown waiters when %s throws",
    async (method) => {
      vi.useFakeTimers();
      const { registry, socket, close, terminate } = setup(false);
      const failure = new Error("socket shutdown failed");
      const operation = method === "close" ? close : terminate;
      operation.mockImplementation(() => {
        throw failure;
      });
      const rejected = assert.rejects(registry.stop(), failure);
      if (method === "terminate") await vi.advanceTimersByTimeAsync(1000);
      await rejected;
      assert.equal(vi.getTimerCount(), 0);
      assert.equal(socket.listenerCount("close"), 1);
    },
  );

  it("clears the shutdown timer after a normal close handshake", async () => {
    vi.useFakeTimers();
    const { registry, terminate, stream } = setup(true);
    await registry.stop();
    assert.equal(vi.getTimerCount(), 0);
    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(terminate.mock.calls.length, 0);
    assert.equal(stream.failures().length, 0);
  });

  function setupProviderRead() {
    vi.useFakeTimers();
    const { registry, daemon, socket } = setup(true);
    const send = vi.spyOn(socket, "send");
    const receive = (message: unknown) => {
      socket.emit("message", Buffer.from(JSON.stringify({ type: "session", message })));
    };
    receive({
      type: "status",
      payload: {
        status: "server_info",
        serverId: daemon.serverId,
        permissions: daemon.permissions,
        features: { providersSnapshot: true },
      },
    });
    const connection = registry.connection(daemon.id);
    assert(connection);
    const requestId = () => {
      const sent = send.mock.calls.at(-1)?.[0];
      assert(typeof sent === "string");
      return z.object({ message: z.object({ requestId: z.string() }) }).parse(JSON.parse(sent))
        .message.requestId;
    };
    return {
      registry,
      daemon,
      socket,
      send,
      connection,
      requestId,
      receive,
      isPending: (id: string) => registry["pendingByDaemon"].get(daemon.id)?.has(id) ?? false,
    };
  }

  it.each(["getProviderSnapshot", "refreshProviderSnapshot"] as const)(
    "removes %s after 20 seconds without an answer",
    async (method) => {
      const { connection, requestId, isPending } = setupProviderRead();
      const rejected = assert.rejects(connection[method]({}), (error: unknown) => {
        assert(error instanceof Error);
        assert.equal(error.message, "daemon_provider_timeout");
        assert.equal(classifyFailure(error), "timeout");
        return true;
      });
      const id = requestId();

      await vi.advanceTimersByTimeAsync(19_999);
      assert.equal(isPending(id), true);
      await vi.advanceTimersByTimeAsync(1);

      await rejected;
      assert.equal(isPending(id), false);
      assert.equal(vi.getTimerCount(), 0);
    },
  );

  const validationAgent = { provider: "codex", model: "m", mode: "default", options: {} };

  it("removes agent validation after 20 seconds without an answer", async () => {
    const { connection, requestId, isPending } = setupProviderRead();
    const rejected = assert.rejects(
      connection.validateAgentConfiguration(validationAgent),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.equal(error.message, "daemon_validation_timeout");
        assert.equal(classifyFailure(error), "timeout");
        return true;
      },
    );
    const id = requestId();

    await vi.advanceTimersByTimeAsync(19_999);
    assert.equal(isPending(id), true);
    await vi.advanceTimersByTimeAsync(1);

    await rejected;
    assert.equal(isPending(id), false);
    assert.equal(vi.getTimerCount(), 0);
  });

  it("clears the validation deadline when the daemon answers in time", async () => {
    const { connection, requestId, receive } = setupProviderRead();
    const verdict = connection.validateAgentConfiguration(validationAgent);
    await vi.advanceTimersByTimeAsync(19_999);
    assert.equal(vi.getTimerCount(), 1);
    receive({
      type: "hub.execution.agent.validate.response",
      payload: { requestId: requestId(), valid: true, issues: [], error: null },
    });

    assert.deepEqual(await verdict, { valid: true });
    assert.equal(vi.getTimerCount(), 0);
  });

  it("clears the provider deadline when a snapshot arrives in time", async () => {
    const { connection, requestId, receive } = setupProviderRead();
    const snapshot = connection.getProviderSnapshot({});
    await vi.advanceTimersByTimeAsync(19_999);
    const payload = { requestId: requestId(), entries: [], generatedAt: new Date().toISOString() };
    receive({ type: "get_providers_snapshot_response", payload });

    assert.deepEqual(await snapshot, payload);
    assert.equal(vi.getTimerCount(), 0);
  });

  it("ignores a late snapshot answer while a retry is pending", async () => {
    const { connection, requestId, receive, isPending } = setupProviderRead();
    const rejected = assert.rejects(connection.getProviderSnapshot({}), {
      message: "daemon_provider_timeout",
    });
    const expiredId = requestId();
    await vi.advanceTimersByTimeAsync(20_000);
    await rejected;

    const retry = connection.getProviderSnapshot({});
    const payload = { requestId: requestId(), entries: [], generatedAt: new Date().toISOString() };
    receive({
      type: "get_providers_snapshot_response",
      payload: { ...payload, requestId: expiredId },
    });
    assert.equal(isPending(expiredId), false);
    assert.equal(isPending(payload.requestId), true);
    assert.equal(vi.getTimerCount(), 1);

    receive({ type: "get_providers_snapshot_response", payload });
    assert.deepEqual(await retry, payload);
  });

  it("clears the provider deadline on an RPC error", async () => {
    const { connection, requestId, receive } = setupProviderRead();
    const rejected = assert.rejects(connection.refreshProviderSnapshot({}), {
      message: "refresh failed",
    });
    receive({ type: "rpc_error", payload: { requestId: requestId(), error: "refresh failed" } });

    await rejected;
    assert.equal(vi.getTimerCount(), 0);
  });

  it("clears the provider deadline when a refresh is not acknowledged", async () => {
    const { connection, requestId, receive, isPending } = setupProviderRead();
    const rejected = assert.rejects(connection.refreshProviderSnapshot({}), {
      message: "daemon provider refresh was not acknowledged",
    });
    const id = requestId();
    receive({
      type: "refresh_providers_snapshot_response",
      payload: { requestId: id, acknowledged: false },
    });

    await rejected;
    assert.equal(isPending(id), false);
    assert.equal(vi.getTimerCount(), 0);
  });

  it("removes a pending provider request and clears its deadline when send throws", async () => {
    const { connection, send, requestId, isPending } = setupProviderRead();
    const failure = new Error("send failed");
    send.mockImplementationOnce(() => {
      throw failure;
    });

    await assert.rejects(connection.getProviderSnapshot({}), (error) => error === failure);
    assert.equal(isPending(requestId()), false);
    assert.equal(vi.getTimerCount(), 0);
  });

  it("rejects old provider requests and clears their deadlines when a socket is replaced", async () => {
    const { connection, registry, daemon, requestId, isPending } = setupProviderRead();
    const disconnected = { message: "daemon disconnected" };
    const snapshotRejected = assert.rejects(connection.getProviderSnapshot({}), disconnected);
    const snapshotId = requestId();
    const refreshRejected = assert.rejects(connection.refreshProviderSnapshot({}), disconnected);
    const refreshId = requestId();
    assert.equal(vi.getTimerCount(), 2);

    registry.accept(daemon, unopenedSocket());

    await Promise.all([snapshotRejected, refreshRejected]);
    assert.equal(isPending(snapshotId), false);
    assert.equal(isPending(refreshId), false);
    assert.equal(vi.getTimerCount(), 0);
  });

  it("fails a request that loses its daemon as an upstream failure, not an internal one", async () => {
    const { connection, registry, daemon } = setupProviderRead();
    const rejected = assert.rejects(
      connection.getProviderSnapshot({}),
      (error) =>
        error instanceof DaemonDisconnectedError &&
        error.message === "daemon disconnected" &&
        classifyFailure(error) === "upstreamUnavailable",
    );

    registry.accept(daemon, unopenedSocket());

    await rejected;
  });

  it.each(["disconnect", "stop"] as const)("clears the provider deadline on %s", async (event) => {
    const { connection, registry, socket } = setupProviderRead();
    const rejected = assert.rejects(
      connection.getProviderSnapshot({}),
      (error) =>
        error instanceof DaemonDisconnectedError &&
        error.message === "daemon disconnected" &&
        classifyFailure(error) === "upstreamUnavailable",
    );
    if (event === "disconnect") socket.emit("close", 1000, Buffer.alloc(0));
    else await registry.stop();

    await rejected;
    // Only the offline warning timer may outlive a disconnect, and stop clears it.
    assert.equal(vi.getTimerCount(), event === "disconnect" ? 1 : 0);
    await registry.stop();
    assert.equal(vi.getTimerCount(), 0);
  });
});

describe("daemon socket protocol negotiation", () => {
  it.each([
    {
      offered: true,
      expectedProtocol: "1",
      expectsHello: true,
      expectsReady: false,
    },
    {
      offered: false,
      expectedProtocol: undefined,
      expectsHello: false,
      expectsReady: true,
    },
  ])(
    "negotiates the standard session only when offered=$offered",
    async ({ offered, expectedProtocol, expectsHello, expectsReady }) => {
      const secret = "daemon-secret";
      const now = new Date();
      const daemon: DaemonRecord = {
        id: randomUUID(),
        slug: "negotiation-daemon",
        machineId: randomUUID(),
        serverId: randomUUID(),
        daemonPublicKey: "public-key",
        credentialVerifier: createHash("sha256").update(secret).digest("base64url"),
        permissions: ["hub.execute"],
        registeredByApiKeyId: null,
        registeredByCliCredentialId: null,
        status: "active",
        presence: "offline",
        connectedAt: null,
        disconnectedAt: null,
        daemonVersion: null,
        lastCloseCode: null,
        lastCloseReason: null,
        lastSeenAt: now,
        createdAt: now,
      };
      const registry = new ActiveDaemonRegistry({
        touchDaemon: async () => undefined,
        setDaemonVersion: async () => undefined,
        setDaemonPresence: async () => undefined,
        recordDaemonClose: async () => undefined,
      });
      const server = createServer();
      const handleUpgrade = createDaemonUpgradeHandler(
        { findDaemonById: async () => daemon },
        registry,
      );
      server.on("upgrade", (request, socket, head) => {
        void handleUpgrade(request, socket, head);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      assert(address && typeof address !== "string");
      const messages: string[] = [];
      let negotiatedProtocol: string | string[] | undefined;
      const client = new WebSocket(`ws://127.0.0.1:${address.port}/api/daemons/socket`, {
        headers: {
          authorization: `Bearer ${secret}`,
          "x-paseo-daemon-id": daemon.id,
          ...(offered ? { "x-paseo-session-protocol": "1" } : {}),
        },
      });
      client.on("upgrade", (response) => {
        negotiatedProtocol = response.headers["x-paseo-session-protocol"];
      });
      client.on("message", (data: RawData) => {
        messages.push(rawDataToText(data));
      });
      const hellos = () =>
        messages.flatMap((message) => {
          const parsed = HubDaemonHelloSchema.safeParse(JSON.parse(message));
          return parsed.success ? [parsed.data] : [];
        });
      const receivedHello = () => hellos().length > 0;
      try {
        await new Promise<void>((resolve, reject) => {
          client.once("open", resolve);
          client.once("error", reject);
        });
        if (expectsHello)
          await vi.waitFor(() => assert.equal(receivedHello(), true), { timeout: 1_000 });
        assert.equal(negotiatedProtocol, expectedProtocol);
        if (expectsHello) {
          assert.deepEqual(hellos()[0]?.capabilities, {
            all_providers: true,
            selective_agent_timeline: true,
            background_agents: true,
          });
        }
        assert.equal(registry.connection(daemon.id) !== undefined, expectsReady);
      } finally {
        if (client.readyState !== WebSocket.CLOSED) {
          const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
          client.close();
          await closed;
        }
        await registry.stop();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      assert.equal(receivedHello(), expectsHello);
    },
  );
});

describe("daemon socket generations", () => {
  it("does not expose a physical socket until standard session bootstrap completes", async () => {
    await daemon.replaceConnection(false);

    assert.equal(daemon.connected(), false);
    await daemon.completeServerInfo();

    assert.equal(daemon.connected(), true);
  });

  it("rejects a session whose effective permissions differ from enrollment", async () => {
    await daemon.replaceConnection(false);
    await daemon.completeServerInfo([]);

    await daemon.waitUntilCurrentClosed();
    assert.equal(daemon.connected(), false);
  });

  it("keeps a legacy daemon connected without sending the standard hello", async () => {
    await daemon.replaceConnection(false, "legacy");

    assert.equal(daemon.connected(), true);
  });

  let daemon: DaemonRegistryHarness;
  let stream: FailureLogStream;

  beforeEach(async () => {
    stream = new FailureLogStream();
    daemon = await DaemonRegistryHarness.start(createLogger(stream));
  });

  afterEach(async () => {
    await daemon.stop();
  });

  it("rejects superseded requests before close and keeps the replacement usable", async () => {
    const oldCreate = await daemon.pendingCreate("old-create");

    const replacement = await daemon.replaceConnection();

    assert.equal(replacement.supersededClosed, false);
    await assert.rejects(oldCreate.promise, {
      name: DaemonResponseLostError.name,
      message: "daemon response was lost",
    });
    assert.deepEqual(await daemon.completeCreate("new-create", "agent-new"), {
      id: "agent-new",
      workspaceId: "workspace-agent-new",
      status: "idle",
    });
  });

  it("forwards only structured MCP grants with opaque provider options", async () => {
    const pending = await daemon.pendingCreate("contract-create");

    assert.deepEqual(
      z.record(z.string(), z.unknown()).parse(pending.request["config"])["providerOptions"],
      {
        permission: { edit: "ask", bash: "deny" },
      },
    );
    assert.deepEqual(
      z.record(z.string(), z.unknown()).parse(pending.request["config"])["toolPolicy"],
      {
        preapproved: [{ kind: "mcp", server: "hub", tool: "finish_execution" }],
      },
    );
  });

  it("delegates provider, model, mode, and structured option validation to the daemon", async () => {
    const pending = await daemon.pendingAgentValidation();

    assert.equal(pending.request["provider"], "definitely-not-installed");
    assert.equal(pending.request["model"], "imaginary-model");
    assert.equal(pending.request["modeId"], "imaginary-mode");
    assert.deepEqual(pending.request["providerOptions"], { nonsense: true });
    daemon.respondAgentValidation(pending);

    assert.deepEqual(await pending.promise, {
      valid: false,
      issues: [
        { path: ["provider"], message: "provider is unavailable" },
        {
          path: ["options", "nonsense"],
          message: "unrecognized provider option",
        },
      ],
    });
  });

  it("reads and refreshes provider capabilities through the Hub execution session", async () => {
    const refresh = await daemon.pendingProviderRefresh();
    assert.deepEqual(
      { cwd: refresh.request["cwd"], providers: refresh.request["providers"] },
      { cwd: "/workspace", providers: ["codex"] },
    );
    daemon.respondProviderRefresh(refresh);
    await refresh.promise;

    const snapshot = await daemon.pendingProviderSnapshot();
    daemon.respondProviderSnapshot(snapshot);

    assert.deepEqual((await snapshot.promise).entries, [
      {
        provider: "codex",
        status: "ready",
        enabled: true,
        models: [
          {
            provider: "codex",
            id: "gpt-5.4",
            label: "GPT-5.4",
            thinkingOptions: [{ id: "xhigh", label: "Extra high" }],
          },
        ],
        modes: [{ id: "full-access", label: "Full access" }],
      },
    ]);
  });

  it("waits for offline presence before shutdown completes", async () => {
    daemon.holdOfflinePresence();

    daemon.beginStop();
    await daemon.offlinePresenceBegins();

    assert.equal(await daemon.shutdownCompleted(), false);
    daemon.persistOfflinePresence();
    await daemon.shutdownCompletes();
  });

  it("logs an offline-presence storage rejection exactly once", async () => {
    const canary = "offline-presence-secret-7e12";
    daemon.failOfflinePresence(new Error(canary));
    await daemon.disconnectCurrent();
    await vi.waitFor(() => assert.equal(stream.failures().length, 1));
    await daemon.stop();

    assertOneFailure(stream, {
      operation: "daemon.presence.offline",
      component: "daemons",
      canary,
    });
  });

  it("logs a connected recovery rejection without blocking later handlers", async () => {
    const canary = "connected-recovery-secret-32f1";
    let laterHandlerRan = false;
    daemon.onConnected(() => Promise.reject(new Error(canary)));
    daemon.onConnected(() => {
      laterHandlerRan = true;
    });
    await daemon.replaceConnection();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(laterHandlerRan, true);
    assertOneFailure(stream, {
      operation: "daemon.connected.handler",
      component: "daemons",
      canary,
    });
  });

  it("closes malformed WebSocket JSON intentionally and logs no payload", async () => {
    const canary = "malformed-websocket-secret-a83f";
    daemon.sendRaw(`not-json-${canary}`);
    await daemon.waitUntilCurrentClosed();
    await new Promise((resolve) => setImmediate(resolve));

    assertOneFailure(stream, {
      operation: "daemon.websocket.message.parse",
      component: "daemons",
      failureKind: "validation",
      level: 40,
      canary,
    });
  });

  it("pairs ordinary control acknowledgements by request", async () => {
    const pending = await daemon.pendingControl("execution-1", "archive");

    daemon.respondControl(pending, { requestId: "request-stale" });
    assert.equal(await daemon.requestSettled(pending.promise), false);
    daemon.respondControl(pending);

    await pending.promise;
  });

  it("rejects execution-control acknowledgements from a superseded generation", async () => {
    const pending = await daemon.pendingControl("execution-1", "interrupt");

    await daemon.replaceConnection();

    await assert.rejects(pending.promise, DaemonResponseLostError);
  });

  it("survives an invalid WebSocket close code instead of crashing the process", async () => {
    // Real production crash: a peer sending a close frame with a code the
    // protocol forbids on the wire (1006 is reserved and must never be
    // sent) makes `ws`'s Receiver emit `error` on the server socket. With
    // no `error` listener, Node rethrows it as an uncaught exception and
    // kills the whole Hub process. If `accept()` regresses, this test
    // crashes the worker instead of merely failing an assertion.
    daemon.sendInvalidClose(1006);
    await daemon.waitUntilCurrentClosed();
    await new Promise((resolve) => setImmediate(resolve));

    assertOneFailure(stream, {
      operation: "daemon.socket.error",
      component: "daemons",
      failureKind: "network",
      canary: "invalid-close-code-1006-never-logged",
    });
  });
});

describe("daemon socket heartbeat", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  });

  async function connectDaemon(options: {
    autoPong: boolean;
    sessionProtocol: "legacy" | "session-v1";
  }) {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const now = new Date();
    const daemon: DaemonRecord = {
      id: randomUUID(),
      slug: "heartbeat-daemon",
      machineId: randomUUID(),
      serverId: randomUUID(),
      daemonPublicKey: "public-key",
      credentialVerifier: "verifier",
      permissions: ["hub.execute"],
      registeredByApiKeyId: null,
      registeredByCliCredentialId: null,
      status: "active",
      presence: "offline",
      connectedAt: null,
      disconnectedAt: null,
      daemonVersion: null,
      lastCloseCode: null,
      lastCloseReason: null,
      lastSeenAt: now,
      createdAt: now,
    };
    const stream = new FailureLogStream();
    const presence: string[] = [];
    const closes: DaemonCloseInfo[] = [];
    const registry = new ActiveDaemonRegistry(
      {
        touchDaemon: async () => undefined,
        setDaemonVersion: async () => undefined,
        setDaemonPresence: async (_id, value) => {
          presence.push(value);
        },
        recordDaemonClose: async (_id, _connectionId, close) => {
          closes.push(close);
        },
      },
      undefined,
      createLogger(stream),
    );
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    cleanups.push(async () => {
      await registry.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert(address !== null && typeof address === "object");
    const accepted = new Promise<WebSocket>((resolve) => server.once("connection", resolve));
    const client = new WebSocket(`ws://127.0.0.1:${address.port}`, {
      autoPong: options.autoPong,
    });
    cleanups.push(async () => {
      client.terminate();
    });
    const pings: number[] = [];
    client.on("ping", () => pings.push(pings.length));
    client.on("message", (data: RawData) => {
      if (!HubDaemonHelloSchema.safeParse(JSON.parse(rawDataToText(data))).success) return;
      client.send(
        JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: { status: "server_info", serverId: "heartbeat", permissions: ["hub.execute"] },
          },
        }),
      );
    });
    const clientClosed = new Promise<number>((resolve) => {
      client.once("close", (code) => resolve(code));
    });
    await new Promise<void>((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });
    const socket = await accepted;
    // vi.waitFor advances fake timers on every poll, which would move the heartbeat clock.
    const ready = new Promise<void>((resolve) => registry.onConnected(() => resolve()));
    registry.accept(daemon, socket, options.sessionProtocol);
    await ready;
    return { registry, daemon, client, socket, pings, presence, closes, stream, clientClosed };
  }

  async function heartbeatAnswered(socket: WebSocket): Promise<void> {
    const pong = once(socket, "pong");
    await vi.advanceTimersByTimeAsync(30_000);
    await pong;
  }

  function closeRecords(stream: FailureLogStream) {
    return stream.records().filter((record) => record["operation"] === "daemon.socket.closed");
  }

  it("keeps an idle daemon connected past the proxy idle window", async () => {
    const { registry, daemon, socket, pings, presence } = await connectDaemon({
      autoPong: true,
      sessionProtocol: "session-v1",
    });

    for (let interval = 0; interval < 10; interval += 1) await heartbeatAnswered(socket);

    assert.equal(pings.length, 10);
    assert.equal(socket.readyState, WebSocket.OPEN);
    assert.notEqual(registry.connection(daemon.id), undefined);
    assert.deepEqual(presence, ["connected"]);
  });

  it("keeps a legacy daemon that sends no keepalive of its own connected", async () => {
    const { registry, daemon, client, socket, pings } = await connectDaemon({
      autoPong: true,
      sessionProtocol: "legacy",
    });
    let clientPings = 0;
    socket.on("ping", () => {
      clientPings += 1;
    });

    for (let interval = 0; interval < 10; interval += 1) await heartbeatAnswered(socket);

    assert.equal(clientPings, 0);
    assert.equal(pings.length, 10);
    assert.equal(client.readyState, WebSocket.OPEN);
    assert.notEqual(registry.connection(daemon.id), undefined);
  });

  it("terminates a daemon that stops answering pings after 90 seconds and logs the close", async () => {
    const { registry, daemon, client, socket, pings, presence, closes, stream, clientClosed } =
      await connectDaemon({
        autoPong: false,
        sessionProtocol: "session-v1",
      });

    for (let interval = 0; interval < 2; interval += 1) {
      const ping = once(client, "ping");
      await vi.advanceTimersByTimeAsync(30_000);
      await ping;
    }
    await vi.advanceTimersByTimeAsync(29_999);
    assert.equal(socket.readyState, WebSocket.OPEN);
    assert.equal(pings.length, 2);
    assert.notEqual(registry.connection(daemon.id), undefined);

    await vi.advanceTimersByTimeAsync(1);
    assert.notEqual(socket.readyState, WebSocket.OPEN);
    assert.equal(await clientClosed, 1006);
    await vi.waitFor(() => assert.deepEqual(presence, ["connected", "offline"]));
    assert.deepEqual(closes, [{ code: 1006, reason: "heartbeat timeout" }]);
    assert.equal(registry.connection(daemon.id), undefined);
    const [record, ...rest] = closeRecords(stream);
    assert.deepEqual(rest, []);
    assert.equal(record?.["level"], 40);
    assert.equal(record["msg"], "daemon socket closed after missed heartbeat");
    assert.equal(record["daemonId"], daemon.id);
    assert.equal(record["closeCode"], 1006);
    assert.equal(record["closeReason"], "heartbeat timeout");
    assert.equal(typeof record["connectedMs"], "number");
  });

  it("measures the 90 seconds from the latest pong", async () => {
    const { client, socket } = await connectDaemon({
      autoPong: false,
      sessionProtocol: "session-v1",
    });
    const ping = once(client, "ping");
    await vi.advanceTimersByTimeAsync(30_000);
    await ping;
    await vi.advanceTimersByTimeAsync(5_000);
    const pong = once(socket, "pong");
    client.pong();
    await pong;

    await vi.advanceTimersByTimeAsync(89_999);
    assert.equal(socket.readyState, WebSocket.OPEN);
    await vi.advanceTimersByTimeAsync(1);
    assert.notEqual(socket.readyState, WebSocket.OPEN);
  });

  it("logs the close code of an ordinary disconnect without peer-supplied reason text", async () => {
    const { client, stream } = await connectDaemon({
      autoPong: true,
      sessionProtocol: "session-v1",
    });
    const canary = "close-reason-secret-41c7";

    client.close(4000, canary);
    await vi.waitFor(() => assert.equal(closeRecords(stream).length, 1));

    const [record] = closeRecords(stream);
    assert.equal(record?.["level"], 30);
    assert.equal(record["msg"], "daemon socket closed");
    assert.equal(record["closeCode"], 4000);
    assert.equal(record["closeReason"], "peer");
    assert.equal(stream.text().includes(canary), false);
  });

  it("logs the reason Hub gave when it replaces a daemon socket", async () => {
    const { registry, daemon, socket, stream } = await connectDaemon({
      autoPong: true,
      sessionProtocol: "legacy",
    });

    registry.accept(daemon, unopenedReplacement(), "legacy");
    await once(socket, "close");

    const [record] = closeRecords(stream);
    assert.equal(record?.["closeCode"], 4001);
    assert.equal(record["closeReason"], "replaced");
  });

  function unopenedReplacement(): WebSocket {
    const replacement = z
      .instanceof(WebSocket)
      .parse(Reflect.construct(WebSocket, [null, undefined, { autoPong: true }]));
    vi.spyOn(replacement, "close").mockImplementation(() => {
      replacement.emit("close", 1001, Buffer.alloc(0));
    });
    return replacement;
  }
});
