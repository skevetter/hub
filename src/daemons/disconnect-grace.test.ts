import { describe, expect, it } from "vitest";
import {
  DAEMON_PEER_FRESH_MS,
  holdsPeerConnection,
  peerSeenSince,
  readDaemonDisconnectGraceMs,
} from "./disconnect-grace.js";

const VARIABLE = "PASEO_HUB_DAEMON_DISCONNECT_GRACE_MINUTES";

describe("daemon disconnect grace settings", () => {
  it.each([
    [undefined, 15],
    [" \t ", 15],
    ["0", 0],
    ["1", 1],
    ["15", 15],
    ["60", 60],
    [" 30 ", 30],
  ])("reads %j as %i minutes", (value, minutes) => {
    const env = value === undefined ? {} : { [VARIABLE]: value };
    expect(readDaemonDisconnectGraceMs(env)).toBe(minutes * 60_000);
  });

  it.each(["61", "-1", "1.5", "abc"])("rejects %j", (value) => {
    expect(() => readDaemonDisconnectGraceMs({ [VARIABLE]: value })).toThrow(
      /PASEO_HUB_DAEMON_DISCONNECT_GRACE_MINUTES.*1 to 60/u,
    );
  });
});

describe("peer connection evidence", () => {
  const STARTED = Date.parse("2026-12-04T10:00:00Z");
  const row = (presence: "offline" | "connected", seenMsAfterStart: number) => ({
    presence,
    lastSeenAt: new Date(STARTED + seenMsAfterStart),
  });

  it("accepts a connected row refreshed while this process has been running", () => {
    const now = STARTED + 60_000;
    expect(holdsPeerConnection(row("connected", 30_000), peerSeenSince(STARTED, now))).toBe(true);
  });

  it("ignores a row last refreshed before this process started", () => {
    const now = STARTED + 60_000;
    expect(holdsPeerConnection(row("connected", -1), peerSeenSince(STARTED, now))).toBe(false);
  });

  it("ignores a row that stopped being refreshed for the freshness window", () => {
    const now = STARTED + 10 * DAEMON_PEER_FRESH_MS;
    const seenSince = peerSeenSince(STARTED, now);
    expect(holdsPeerConnection(row("connected", 9 * DAEMON_PEER_FRESH_MS - 1), seenSince)).toBe(
      false,
    );
    expect(holdsPeerConnection(row("connected", 9 * DAEMON_PEER_FRESH_MS), seenSince)).toBe(true);
  });

  it("ignores an offline row however recent", () => {
    expect(
      holdsPeerConnection(row("offline", 30_000), peerSeenSince(STARTED, STARTED + 60_000)),
    ).toBe(false);
  });
});
