import type { HomeSnapshot } from "./dashboard.js";
import { failingTriggers } from "./trigger-health.js";

export interface NeedsYou {
  failing: number;
  /** Labels of the apps whose grant no longer covers what Hub needs. */
  unauthorizedApps: readonly string[];
  /** Offline and cannotExecute never overlap: a daemon that is down is only reported as offline. */
  daemons: { total: number; offline: number; cannotExecute: number };
  stopped: HomeSnapshot["stoppedTriggers"];
}

/** The four things that need a person. Each reads as zero when it is fine, never as absent. */
export function needsYou(data: HomeSnapshot): NeedsYou {
  const offline = data.daemons.filter(({ presence }) => presence !== "connected");
  const cannotExecute = data.daemons.filter(
    ({ presence, canExecute }) => presence === "connected" && !canExecute,
  );
  return {
    failing: failingTriggers(data),
    unauthorizedApps: data.connections
      .filter(({ needsAuthorization }) => needsAuthorization)
      .map(({ label }) => label),
    daemons: {
      total: offline.length + cannotExecute.length,
      offline: offline.length,
      cannotExecute: cannotExecute.length,
    },
    stopped: data.stoppedTriggers,
  };
}
