import { expect, it, vi } from "vitest";
import type { DurableProviderEvent } from "../../../../db/types.js";
import type { TriggerHandler } from "../../../index.js";
import {
  acceptSlackEvent,
  SlackEventIntakeValidationError,
  startSlackDispatch,
  type SlackEventIntakeOptions,
} from "./intake.js";

function callback() {
  return {
    type: "event_callback",
    team_id: "T123",
    api_app_id: "A123",
    event_id: "E1",
    event_time: 1_700_000_000,
    event: {
      type: "app_mention",
      user: "U123",
      channel: "C123",
      text: "hello",
      ts: "1700000000.001",
      event_ts: "1700000000.001",
    },
  };
}

it("rejects malformed callbacks and callbacks for a different app", async () => {
  const accept = vi.fn<SlackEventIntakeOptions["accept"]>();
  const options = { appId: "A123", accept };
  await expect(acceptSlackEvent({}, "hash", new Set(), options)).rejects.toBeInstanceOf(
    SlackEventIntakeValidationError,
  );
  await expect(
    acceptSlackEvent({ ...callback(), api_app_id: "other" }, "hash", new Set(), options),
  ).rejects.toBeInstanceOf(SlackEventIntakeValidationError);
  expect(accept).not.toHaveBeenCalled();
});

it("ignores unsupported events without durable acceptance", async () => {
  const accept = vi.fn<SlackEventIntakeOptions["accept"]>();
  const payload = { ...callback(), event: { type: "message" } };
  await expect(
    acceptSlackEvent(payload, "hash", new Set(), { appId: "A123", accept }),
  ).resolves.toEqual([]);
  expect(accept).not.toHaveBeenCalled();
});

it("marks events with no handlers as configuration unavailable and does not dispatch drops", async () => {
  const accept = vi.fn<SlackEventIntakeOptions["accept"]>().mockResolvedValue({
    status: "dropped",
    receiptId: "receipt-1",
    reason: "configuration_unavailable",
  });
  await expect(
    acceptSlackEvent(callback(), "hash", new Set(), { appId: "A123", accept }),
  ).resolves.toEqual([]);
  expect(accept).toHaveBeenCalledWith(
    expect.objectContaining({
      teamId: "T123",
      deliveryId: "slack-E1",
      signatureHash: "hash",
      source: "slack.mention",
      receivedAt: new Date(1_700_000_000_000),
      dropReason: "configuration_unavailable",
    }),
  );
});

it("returns accepted events and ignores duplicates", async () => {
  const event = durableEvent();
  const accept = vi
    .fn<SlackEventIntakeOptions["accept"]>()
    .mockResolvedValueOnce({ status: "accepted", receiptId: "receipt-1", events: [event] })
    .mockResolvedValueOnce({ status: "duplicate", receiptId: "receipt-1" });
  const handlers = new Set<TriggerHandler>([() => Promise.resolve()]);
  const options = { appId: "A123", accept };
  await expect(acceptSlackEvent(callback(), "hash", handlers, options)).resolves.toEqual([event]);
  expect(accept.mock.calls[0]?.[0]).not.toHaveProperty("dropReason");
  await expect(acceptSlackEvent(callback(), "hash", handlers, options)).resolves.toEqual([]);
});

function durableEvent(): DurableProviderEvent {
  return {
    providerEventReceiptId: "receipt-1",
    organizationId: "org-1",
    projectId: "project-1",
    configurationRevisionId: "revision-1",
    deliveryId: "slack-E1",
    source: "slack.mention",
    payload: {},
    receivedAt: new Date(0),
    connectionId: null,
    resourceId: "T123",
  };
}

it("keeps allSettled pending while one handler hangs after another rejects", async () => {
  const failure = new Error("handler failed");
  const hung = Promise.withResolvers<undefined>();
  const handlers = new Set<TriggerHandler>([() => Promise.reject(failure), () => hung.promise]);
  const onSettled = vi.fn();
  const dispatch = startSlackDispatch([durableEvent()], handlers, onSettled);
  const settled = vi.fn();
  void dispatch.allSettled.then(settled);

  await expect(dispatch.result).rejects.toBe(failure);
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  expect(onSettled).not.toHaveBeenCalled();

  hung.resolve(undefined);
  await dispatch.allSettled;
  expect(settled).toHaveBeenCalledOnce();
});

it("turns a handler that throws synchronously into a rejection and still runs the others", async () => {
  const failure = new Error("sync failure");
  const second = vi.fn<TriggerHandler>(() => Promise.resolve());
  const handlers = new Set<TriggerHandler>([
    () => {
      throw failure;
    },
    second,
  ]);
  const dispatch = startSlackDispatch([durableEvent()], handlers);

  await expect(dispatch.result).rejects.toBe(failure);
  await dispatch.allSettled;
  expect(second).toHaveBeenCalledOnce();
});

it("reports each event as settled once every handler for it succeeds", async () => {
  const onSettled = vi.fn();
  const event = durableEvent();
  const dispatch = startSlackDispatch([event], new Set([() => Promise.resolve()]), onSettled);

  await dispatch.result;
  expect(onSettled).toHaveBeenCalledExactlyOnceWith(event);
});
