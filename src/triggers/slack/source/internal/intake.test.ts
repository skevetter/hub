import { expect, it, vi } from "vitest";
import type { DurableProviderEvent } from "../../../../db/types.js";
import type { TriggerHandler } from "../../../index.js";
import { startSlackDispatch } from "./intake.js";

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
