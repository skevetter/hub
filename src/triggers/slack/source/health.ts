import type { SlackDeliveryStatus } from "./index.js";

type SlackDeliveryReason = Extract<SlackDeliveryStatus, { state: "actionNeeded" }>["reason"];

export interface SlackDeliveryHealth {
  state: SlackDeliveryStatus["state"] | "none";
  reason?: SlackDeliveryReason;
}

const severity: Readonly<Record<SlackDeliveryHealth["state"], number>> = {
  none: 0,
  connected: 1,
  connecting: 2,
  reconnecting: 3,
  stopped: 4,
  actionNeeded: 5,
};

const publicReasons = new Set<SlackDeliveryReason>([
  "appTokenRejected",
  "socketModeOff",
  "appIdentityMismatch",
]);

export function aggregateSlackDelivery(
  statuses: readonly SlackDeliveryStatus[],
): SlackDeliveryHealth {
  let health: SlackDeliveryHealth = { state: "none" };
  for (const status of statuses) {
    if (severity[status.state] > severity[health.state]) {
      health =
        status.state === "actionNeeded" && publicReasons.has(status.reason)
          ? { state: status.state, reason: status.reason }
          : { state: status.state };
    }
  }
  return health;
}
