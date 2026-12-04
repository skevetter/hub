import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { aggregateSlackDelivery } from "./health.js";
import type { SlackDeliveryStatus } from "./index.js";

const statuses = [
  { state: "connected" },
  { state: "connecting" },
  { state: "reconnecting" },
  { state: "stopped" },
  { state: "actionNeeded", reason: "socketModeOff" },
] as const satisfies readonly SlackDeliveryStatus[];

describe("aggregateSlackDelivery", () => {
  it("reports none without a Socket Mode source", () => {
    assert.deepEqual(aggregateSlackDelivery([]), { state: "none" });
  });

  it.each(statuses)("reports $state", (status) => {
    assert.deepEqual(aggregateSlackDelivery([status]), status);
  });

  it.each(statuses.map((status, index) => ({ status, better: statuses.slice(0, index) })))(
    "prefers $status.state over better states in either order",
    ({ status, better }) => {
      assert.deepEqual(aggregateSlackDelivery([...better, status]), status);
      assert.deepEqual(aggregateSlackDelivery([status, ...better]), status);
    },
  );

  it.each(["appTokenRejected", "appIdentityMismatch"] as const)("preserves %s", (reason) => {
    const status = { state: "actionNeeded", reason } as const;
    assert.deepEqual(aggregateSlackDelivery([status]), status);
  });
});
