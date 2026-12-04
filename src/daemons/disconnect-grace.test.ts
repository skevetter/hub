import { describe, expect, it } from "vitest";
import { readDaemonDisconnectGraceMs } from "./disconnect-grace.js";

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
