import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi, type Mock } from "vitest";
import * as failures from "../../../../failures/index.js";
import { logger } from "../../../../logger.js";
import { assertRealTimersRestored } from "../../../../test-utils/real-timers.js";
import { startSlackSocketFixture } from "../../../../test-utils/slack-socket-fixture.js";
import * as connection from "./connection.js";
import type { DurableProviderEvent } from "../../../../db/types.js";
import type { TriggerHandler } from "../../../index.js";
import {
  createSlackSocketSource,
  SLACK_ACCEPT_TIMEOUT_MS,
  SLACK_DISPATCH_TIMEOUT_MS,
  type SlackSocketSourceOptions,
} from "./socket.js";

let fakeOpen: (() => Promise<ReturnType<TestSocket["connection"]>>) | undefined;

vi.mock("./connection.js", async (importOriginal) => {
  const actual = await importOriginal<typeof connection>();
  return {
    ...actual,
    openSlackSocket: (options: Parameters<typeof actual.openSlackSocket>[0]) =>
      fakeOpen === undefined ? actual.openSlackSocket(options) : fakeOpen(),
  };
});

afterEach(() => {
  vi.useRealTimers();
  assertRealTimersRestored();
});

it("acknowledges malformed and rate-limited envelopes without durable intake", async () => {
  await withSocket(async ({ slack, accept }) => {
    slack.send({ envelope_id: "malformed" });
    slack.send({
      type: "events_api",
      envelope_id: "rate-limited",
      payload: { type: "app_rate_limited", team_id: "T1" },
    });
    await vi.waitFor(() =>
      expect(slack.acks).toEqual([{ envelope_id: "malformed" }, { envelope_id: "rate-limited" }]),
    );
    expect(accept).not.toHaveBeenCalled();
  });
});

it("reports rate limits with the team id without logging payload details", async () => {
  const warn = vi.spyOn(logger, "warn");
  try {
    await withSocket(async ({ slack, accept }) => {
      slack.send({
        type: "events_api",
        envelope_id: "rate",
        payload: { type: "app_rate_limited", team_id: "T1", secret: "private" },
      });
      await vi.waitFor(() => expect(slack.acks).toEqual([{ envelope_id: "rate" }]));
      expect(accept).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        { provider: "slack", operation: "slack.socket.rate_limited", teamId: "T1" },
        "Slack is delaying events for a workspace",
      );
    });
  } finally {
    warn.mockRestore();
  }
});

it("acks invalid envelopes only when their identifier is bounded", async () => {
  await withTransport(async ({ socket, source, report }) => {
    await connect(source);
    emitFrame(socket, { envelope_id: "x".repeat(255) });
    emitFrame(socket, { envelope_id: "x".repeat(256) });
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenNthCalledWith(
      1,
      expect.any(Error),
      expect.objectContaining({ operation: "slack.socket.envelope.parse" }),
      expect.objectContaining({ kind: "validation" }),
    );
    expect(report).toHaveBeenNthCalledWith(
      2,
      expect.any(Error),
      expect.objectContaining({ operation: "slack.socket.envelope.parse" }),
      expect.objectContaining({ kind: "validation" }),
    );
    expect(socket.send).toHaveBeenCalledOnce();
    expect(socket.send).toHaveBeenCalledWith(
      JSON.stringify({ envelope_id: "x".repeat(255) }),
      expect.any(Function),
    );
  });
});

it("requires explicit retry after Slack disables the link", async () => {
  await withSocket(async ({ slack, source }) => {
    slack.send({ type: "disconnect", reason: "link_disabled" });
    await vi.waitFor(() =>
      expect(source.status()).toEqual({ state: "actionNeeded", reason: "socketModeOff" }),
    );
    expect(slack.openCount).toBe(1);
    expect(slack.acks).toEqual([]);

    await source.retry();
    await vi.waitFor(() => expect(source.status()).toEqual({ state: "connected" }));
    expect(slack.openCount).toBe(2);
  });
});

interface SocketTestFixture {
  slack: Awaited<ReturnType<typeof startSlackSocketFixture>>;
  source: ReturnType<typeof createSlackSocketSource>;
  accept: SlackSocketSourceOptions["accept"];
}

async function withSocket(run: (fixture: SocketTestFixture) => Promise<void>): Promise<void> {
  const slack = await startSlackSocketFixture();
  const accept = vi.fn<SlackSocketSourceOptions["accept"]>();
  const source = createSlackSocketSource({
    appId: "A123",
    appToken: "test-token",
    apiUrl: slack.openUrl,
    accept,
  });
  try {
    await source.start(() => Promise.resolve());
    await vi.waitFor(() => expect(source.status()).toEqual({ state: "connected" }));
    await run({ slack, source, accept });
  } finally {
    await source.stop();
    await slack.close();
  }
}

it("grows and caps reconnect backoff, honors retry-after, and resets after connecting", async () => {
  await withTransport(async ({ open, source, socket }) => {
    open.mockRejectedValueOnce(transientFailure(750));
    for (let index = 0; index < 5; index += 1) open.mockRejectedValueOnce(transientFailure());
    await connect(source);
    expect(source.status().state).toBe("connecting");

    for (const [index, delay] of [750, 1062, 2125, 4250, 8500, 15937].entries()) {
      await expectReconnectAfter(open, index + 1, delay);
    }
    expect(source.status().state).toBe("connected");

    socket.close(1006);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(530);
    expect(open).toHaveBeenCalledTimes(7);
    expect(source.status().state).toBe("reconnecting");

    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(8);
    expect(source.status().state).toBe("connected");
  });
});

it("wakes a live backoff when retry is called", async () => {
  await withTransport(async ({ open, source }) => {
    open.mockRejectedValueOnce(transientFailure(5_000));
    await connect(source);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(1);

    await source.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(2);
    expect(source.status().state).toBe("connected");
  });
});

it("reports a failed ack send, closes the socket, and reconnects", async () => {
  await withTransport(async ({ open, source, socket, report }) => {
    const error = new Error("send failed");
    socket.ackError = error;
    await connect(source);
    emitFrame(socket, { type: "interactive", envelope_id: "ack-failure", payload: {} });
    await vi.advanceTimersByTimeAsync(0);

    expect(socket.send).toHaveBeenCalledOnce();
    expect(socket.send).toHaveBeenCalledWith('{"envelope_id":"ack-failure"}', expect.any(Function));
    expect(socket.close).toHaveBeenCalledWith();
    expect(report).toHaveBeenCalledExactlyOnceWith(
      error,
      expect.objectContaining({ operation: "slack.socket.ack" }),
      expect.objectContaining({ kind: "network" }),
    );
    await expectReconnectAfter(open, 1, 531);
    expect(source.status().state).toBe("connected");
  });
});

it("does not ack valid intake that finishes after stop begins", async () => {
  await withTransport(async ({ accept, source, socket }) => {
    const intake = Promise.withResolvers<Awaited<ReturnType<SlackSocketSourceOptions["accept"]>>>();
    accept.mockReturnValueOnce(intake.promise);
    await connect(source);
    emitFrame(socket, mentionEnvelope());
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(accept).toHaveBeenCalledOnce();
      expect(socket.send).not.toHaveBeenCalled();
    } finally {
      const stopped = source.stop();
      intake.resolve({ status: "accepted", events: [], receiptId: "receipt" });
      await stopped;
    }
    expect(source.status().state).toBe("stopped");
    expect(socket.send).not.toHaveBeenCalled();
  });
});

it("reports an intake validation error and acknowledges without closing", async () => {
  await withTransport(async ({ accept, source, socket, report }) => {
    await connect(source);
    emitFrame(socket, {
      ...mentionEnvelope(),
      payload: { ...mentionEnvelope().payload, api_app_id: "A-WRONG" },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(accept).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.any(Error),
      expect.objectContaining({ operation: "slack.socket.envelope.parse" }),
      expect.objectContaining({ kind: "validation" }),
    );
    expect(socket.send).toHaveBeenCalledWith('{"envelope_id":"mention"}', expect.any(Function));
    expect(socket.close).not.toHaveBeenCalled();
    expect(source.status().state).toBe("connected");
  });
});

it("passes a non-validation intake error to handoff failure handling and closes without ack", async () => {
  await withTransport(async ({ accept, source, socket, report }) => {
    const error = new Error("durable intake failed");
    accept.mockRejectedValueOnce(error);
    await connect(source);
    emitFrame(socket, mentionEnvelope());
    await vi.advanceTimersByTimeAsync(0);

    expect(accept).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledExactlyOnceWith(
      error,
      expect.objectContaining({ operation: "slack.socket.handoff" }),
      expect.objectContaining({ kind: "internal" }),
    );
    expect(socket.close).toHaveBeenCalledWith();
    expect(socket.send).not.toHaveBeenCalled();
  });
});

it("does not ack binary, oversized, or disconnect frames", async () => {
  await withTransport(async ({ accept, source, socket, report }) => {
    await connect(source);
    emitFrame(socket, { type: "interactive", envelope_id: "binary", payload: {} }, true);
    emitFrame(socket, {
      type: "interactive",
      envelope_id: "oversized",
      payload: "x".repeat(1_048_576),
    });
    emitFrame(socket, {
      type: "disconnect",
      reason: "refresh_requested",
      envelope_id: "disconnect",
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(report.mock.calls.map(([, context]) => context.operation)).toEqual([
      "slack.socket.envelope.parse",
      "slack.socket.envelope.parse",
    ]);
    expect(socket.close).toHaveBeenCalledExactlyOnceWith(1000, "refresh_requested");
    expect(socket.send).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
  });
});

const ACK_SECOND = '{"envelope_id":"second"}';

it("acks a later event while an earlier trigger handler hangs", async () => {
  await withTransport(async ({ accept, source, socket }) => {
    acceptEveryEvent(accept);
    await connect(source, hangOn("E-hung"));
    emitFrame(socket, mentionEnvelope("first", "E-hung"));
    emitFrame(socket, mentionEnvelope("second", "E-ok"));
    await vi.advanceTimersByTimeAsync(0);

    expect(accept).toHaveBeenCalledTimes(2);
    expect(socket.send).toHaveBeenCalledExactlyOnceWith(ACK_SECOND, expect.any(Function));
  });
});

it("acks an event only after its trigger handlers finish", async () => {
  await withTransport(async ({ accept, source, socket }) => {
    acceptEveryEvent(accept);
    const handled = Promise.withResolvers<undefined>();
    await connect(source, () => handled.promise);
    emitFrame(socket, mentionEnvelope("first", "E-slow"));
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.send).not.toHaveBeenCalled();

    handled.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.send).toHaveBeenCalledExactlyOnceWith(
      '{"envelope_id":"first"}',
      expect.any(Function),
    );
  });
});

it("starts no more handlers while 32 are still running, even after they time out or on stop", async () => {
  await withTransport(async ({ accept, source, socket }) => {
    acceptEveryEvent(accept);
    const releases: Array<() => void> = [];
    const handler = vi.fn<TriggerHandler>(() => releasableHang(releases));
    await connect(source, handler);
    for (let index = 0; index < 33; index += 1) {
      emitFrame(socket, mentionEnvelope(`envelope-${index}`, `E-${index}`));
    }
    await vi.advanceTimersByTimeAsync(SLACK_DISPATCH_TIMEOUT_MS * 2);
    expect(handler).toHaveBeenCalledTimes(32);
    expect(socket.send).not.toHaveBeenCalled();

    releases[0]?.();
    await vi.advanceTimersByTimeAsync(0);
    emitFrame(socket, mentionEnvelope("envelope-32", "E-32"));
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).toHaveBeenCalledTimes(33);

    await source.stop();
    expect(handler).toHaveBeenCalledTimes(33);
  });
}, 5_000);

it("ignores a disconnect frame that was queued on a socket that has since been replaced", async () => {
  await withTransport(async ({ accept, open, sockets, source, socket }) => {
    const held = Promise.withResolvers<Awaited<ReturnType<SlackSocketSourceOptions["accept"]>>>();
    accept.mockReturnValueOnce(held.promise);
    acceptEveryEvent(accept);
    await connect(source);
    emitFrame(socket, mentionEnvelope("first", "E-held"));
    emitFrame(socket, { type: "disconnect", reason: "link_disabled" });
    await vi.advanceTimersByTimeAsync(0);

    socket.close(1006);
    await vi.advanceTimersByTimeAsync(531);
    expect(open).toHaveBeenCalledTimes(2);
    held.resolve({ status: "accepted", receiptId: "receipt-held", events: [] });
    await vi.advanceTimersByTimeAsync(0);

    sockets.at(1)?.close(1006);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(open).toHaveBeenCalledTimes(3);
    expect(source.status().state).not.toBe("actionNeeded");
  });
});

it("starts no handler for an event whose accept finished as shutdown began", async () => {
  await withTransport(async ({ accept, source, socket }) => {
    acceptEveryEvent(accept);
    const deliver = accept.getMockImplementation();
    if (deliver === undefined) throw new Error("accept has no implementation");
    const held = Promise.withResolvers<undefined>();
    accept.mockImplementationOnce(async (input) => {
      await held.promise;
      return deliver(input);
    });
    const handler = vi.fn<TriggerHandler>(() => Promise.resolve());
    await connect(source, handler);
    emitFrame(socket, mentionEnvelope("first", "E-late"));
    await vi.advanceTimersByTimeAsync(0);

    held.resolve(undefined);
    for (let tick = 0; tick < ACCEPT_TO_DISPATCH_TICKS; tick += 1) await Promise.resolve();
    await source.stop();

    expect(handler).not.toHaveBeenCalled();
  });
});

it("warns about a stalled trigger handler without logging the payload, and leaves the event unacked", async () => {
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  try {
    await withTransport(async ({ accept, source, socket }) => {
      acceptEveryEvent(accept);
      await connect(source, hangOn("E-hung"));
      emitFrame(socket, mentionEnvelope("first", "E-hung"));
      await vi.advanceTimersByTimeAsync(SLACK_DISPATCH_TIMEOUT_MS - 1);
      expect(warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(socket.send).not.toHaveBeenCalled();
      expect(socket.close).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          provider: "slack",
          operation: "slack.socket.dispatch_stalled",
          eventType: "app_mention",
          receiptId: "receipt-slack-E-hung",
          projectIds: ["project-1"],
          timeoutMs: SLACK_DISPATCH_TIMEOUT_MS,
        }),
        expect.any(String),
      );
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain("hello");
      expect(logged).not.toContain("test-token");
    });
  } finally {
    warn.mockRestore();
  }
});

it("stops waiting for a hung durable accept and handles the next event", async () => {
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  try {
    await withTransport(async ({ accept, source, socket }) => {
      accept.mockReturnValueOnce(new Promise(() => undefined));
      acceptEveryEvent(accept);
      await connect(source);
      emitFrame(socket, mentionEnvelope("first", "E-hung"));
      emitFrame(socket, mentionEnvelope("second", "E-ok"));
      await vi.advanceTimersByTimeAsync(SLACK_ACCEPT_TIMEOUT_MS - 1);
      expect(accept).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);

      expect(accept).toHaveBeenCalledTimes(2);
      expect(socket.send).toHaveBeenCalledExactlyOnceWith(ACK_SECOND, expect.any(Function));
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: "slack.socket.accept_stalled",
          eventType: "app_mention",
        }),
        expect.any(String),
      );
    });
  } finally {
    warn.mockRestore();
  }
});

it("stops without waiting for a hung trigger handler", async () => {
  await withTransport(async ({ accept, source, socket }) => {
    acceptEveryEvent(accept);
    await connect(source, hangOn("E-hung"));
    emitFrame(socket, mentionEnvelope("first", "E-hung"));
    await vi.advanceTimersByTimeAsync(0);

    await source.stop();
    expect(source.status().state).toBe("stopped");
    expect(socket.send).not.toHaveBeenCalled();
  });
}, 2_000);

it("does not queue a new connection behind a hung accept on the old one", async () => {
  await withTransport(async ({ accept, open, sockets, source, socket }) => {
    accept.mockReturnValueOnce(new Promise(() => undefined));
    acceptEveryEvent(accept);
    await connect(source);
    emitFrame(socket, mentionEnvelope("first", "E-hung"));
    await vi.advanceTimersByTimeAsync(0);

    socket.close(1006);
    await vi.advanceTimersByTimeAsync(531);
    expect(open).toHaveBeenCalledTimes(2);
    const next = sockets.at(1);
    if (next === undefined) throw new Error("the source did not reconnect");
    emitFrame(next, mentionEnvelope("second", "E-ok"));
    await vi.advanceTimersByTimeAsync(0);

    expect(next.send).toHaveBeenCalledExactlyOnceWith(ACK_SECOND, expect.any(Function));
  });
});

it("closes the socket without an ack when a trigger handler rejects", async () => {
  await withTransport(async ({ accept, source, socket, report }) => {
    acceptEveryEvent(accept);
    const error = new Error("handler failed");
    await connect(source, () => Promise.reject(error));
    emitFrame(socket, mentionEnvelope("first", "E-bad"));
    await vi.advanceTimersByTimeAsync(0);

    expect(report).toHaveBeenCalledExactlyOnceWith(
      error,
      expect.objectContaining({ operation: "slack.socket.handoff" }),
      expect.objectContaining({ kind: "internal" }),
    );
    expect(socket.close).toHaveBeenCalledWith();
    expect(socket.send).not.toHaveBeenCalled();
  });
});

// Microtask hops that land stop() after the accept resolved but before the frame handler continues.
// Tuned against the implementation: one fewer hop stops before the accept settles, one more lets
// the handler start first.
const ACCEPT_TO_DISPATCH_TICKS = 5;

function acceptEveryEvent(accept: Mock<SlackSocketSourceOptions["accept"]>) {
  accept.mockImplementation((input) => {
    const receiptId = `receipt-${input.deliveryId}`;
    const event: DurableProviderEvent = {
      providerEventReceiptId: receiptId,
      organizationId: "org-1",
      projectId: "project-1",
      configurationRevisionId: "revision-1",
      deliveryId: input.deliveryId,
      source: input.source,
      payload: input.payload,
      receivedAt: input.receivedAt,
      connectionId: null,
      resourceId: input.teamId,
    };
    return Promise.resolve({ status: "accepted", receiptId, events: [event] });
  });
}

function releasableHang(releases: Array<() => void>): Promise<undefined> {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  releases.push(() => resolve(undefined));
  return promise;
}

function hangOn(eventId: string): TriggerHandler {
  return (event) =>
    event.deliveryId === `slack-${eventId}` ? new Promise(() => undefined) : Promise.resolve();
}

type SendCallback = (error?: Error) => void;

class TestSocket extends EventEmitter {
  readonly closed = Promise.withResolvers<number>();
  ackError?: Error;

  readonly send = vi.fn((_data: string, done: SendCallback) => done(this.ackError));
  readonly ping = vi.fn();
  readonly terminate = vi.fn(() => this.emit("close", 1006));
  readonly close = vi.fn((code: number = 1000, _reason?: string) => {
    this.closed.resolve(code);
    this.emit("close", code);
  });

  connection() {
    return {
      appId: "A123",
      socket: this,
      closed: this.closed.promise,
      close: async (_timeoutMs: number, reason: string) => this.close(1000, reason),
    };
  }
}

function mockTransport() {
  const socket = new TestSocket();
  const sockets = [socket];
  let connected = false;
  const open = vi.fn(() => {
    const transport = connected ? new TestSocket() : socket;
    if (connected) sockets.push(transport);
    connected = true;
    return Promise.resolve(transport.connection());
  });
  return { socket, sockets, open };
}

function socketTestRig() {
  const { socket, sockets, open } = mockTransport();
  const report = vi.spyOn(failures, "reportFailure");
  const accept = vi.fn<SlackSocketSourceOptions["accept"]>();
  const source = createSlackSocketSource({
    appId: "A123",
    appToken: "test-token",
    random: () => 0.53125,
    accept,
  });
  return { socket, sockets, open, report, accept, source };
}

async function withTransport(run: (rig: ReturnType<typeof socketTestRig>) => Promise<void>) {
  const rig = socketTestRig();
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fakeOpen = rig.open;
    await run(rig);
  } finally {
    try {
      await rig.source.stop();
    } finally {
      vi.useRealTimers();
      fakeOpen = undefined;
      rig.report.mockRestore();
    }
  }
}

async function connect(
  source: ReturnType<typeof createSlackSocketSource>,
  handler: TriggerHandler = () => Promise.resolve(),
) {
  await source.start(handler);
  await vi.advanceTimersByTimeAsync(0);
}

function transientFailure(retryAfterMs = 0) {
  return new connection.SlackSocketConnectionError("transient", "test_outage", retryAfterMs);
}

async function expectReconnectAfter(
  open: ReturnType<typeof mockTransport>["open"],
  previousAttempts: number,
  delay: number,
) {
  await vi.advanceTimersByTimeAsync(delay - 1);
  expect(open).toHaveBeenCalledTimes(previousAttempts);
  await vi.advanceTimersByTimeAsync(1);
  expect(open).toHaveBeenCalledTimes(previousAttempts + 1);
}

function emitFrame(socket: TestSocket, frame: unknown, binary = false) {
  socket.emit("message", Buffer.from(JSON.stringify(frame)), binary);
}

function mentionEnvelope(envelopeId = "mention", eventId = "E123") {
  return {
    type: "events_api",
    envelope_id: envelopeId,
    payload: {
      type: "event_callback",
      api_app_id: "A123",
      team_id: "T123",
      event_id: eventId,
      event_time: 1_700_000_000,
      event: {
        type: "app_mention",
        user: "U123",
        channel: "C123",
        text: "<@UBOT> hello",
        ts: "1700000000.001",
        event_ts: "1700000000.001",
      },
    },
  };
}
