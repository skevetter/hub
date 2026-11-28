declare const __HUB_BUILD_ID__: string | undefined;

/** Same value in the client and server bundles of one build; any other value means another build. */
export const BUILD_ID: string =
  typeof __HUB_BUILD_ID__ === "string" && __HUB_BUILD_ID__.length > 0 ? __HUB_BUILD_ID__ : "dev";

export const BUILD_HEADER = "x-hub-build";
export const STALE_HEADER = "x-hub-stale";
export const STALE_MESSAGE = "Hub was updated. Reload to continue.";

const LOG_LIMIT = 64;
const OUTSIDE_LOG_CHARS = /[^A-Za-z0-9_-]/gu;

/** Client-supplied text is cut and stripped before it reaches a log line, so it cannot forge one. */
export function loggable(value: string | null | undefined): string {
  if (value === null || value === undefined || value.length === 0) return "none";
  return value.slice(0, LOG_LIMIT).replace(OUTSIDE_LOG_CHARS, "_");
}
