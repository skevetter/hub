import { describe, expect, it, vi } from "vitest";
import type { DaemonRecord } from "../db/types.js";
import { sweepDisconnectedDaemons } from "./disconnect-sweep.js";

const MINUTE = 60_000;
const GRACE = 15 * MINUTE;
const BOOT = 30 * MINUTE;
const DISCONNECT = BOOT + MINUTE;

type Presence = Pick<DaemonRecord, "presence" | "disconnectedAt">;

function fixture() {
  const executions = new Map<string, string | null>([
    ["first", "daemon"],
    ["second", "daemon"],
  ]);
  const daemon: Presence = { presence: "offline", disconnectedAt: new Date(DISCONNECT) };
  const now = vi.fn(() => DISCONNECT + GRACE + MINUTE);
  const database = {
    findPendingAgentExecutions: vi.fn(async () =>
      Array.from(executions, ([id, daemonId]) => ({ id, daemonId })),
    ),
    findDaemonById: vi.fn<(id: string) => Promise<Presence | undefined>>(async () => daemon),
  };
  const hasConnection = vi.fn<(id: string) => boolean>(() => false);
  const failExecution = vi.fn(async (id: string, _daemonId: string) => {
    executions.delete(id);
  });
  const logger = { warn: vi.fn(), error: vi.fn() };
  return {
    executions,
    daemon,
    options: { database, hasConnection, failExecution, graceMs: GRACE, bootAt: BOOT, now, logger },
  };
}

describe("disconnected daemon sweep", () => {
  it("keeps runs before grace elapses", async () => {
    const { options } = fixture();
    options.now.mockReturnValue(DISCONNECT + GRACE - 1);
    await sweepDisconnectedDaemons(options);
    expect(options.failExecution).not.toHaveBeenCalled();
    expect(options.logger.warn).not.toHaveBeenCalled();
  });

  it("fails both runs once and logs one warning for the daemon", async () => {
    const { options } = fixture();
    await sweepDisconnectedDaemons(options);
    await sweepDisconnectedDaemons(options);
    expect(options.failExecution.mock.calls).toEqual([
      ["first", "daemon"],
      ["second", "daemon"],
    ]);
    expect(options.logger.warn).toHaveBeenCalledExactlyOnceWith(
      { daemonId: "daemon", executionCount: 2, offlineMinutes: 16 },
      "failing runs whose daemon stayed offline past the grace period",
    );
  });

  it("keeps runs with a live connection even if the row reports an old outage", async () => {
    const { options } = fixture();
    options.hasConnection.mockReturnValue(true);
    await sweepDisconnectedDaemons(options);
    expect(options.failExecution).not.toHaveBeenCalled();
  });

  it.each(["offline", "connected"] as const)(
    "starts the grace at Hub boot for a stale %s row",
    async (presence) => {
      const { daemon, options } = fixture();
      daemon.presence = presence;
      daemon.disconnectedAt = new Date(BOOT - GRACE);
      options.now.mockReturnValue(BOOT + GRACE - 1);
      await sweepDisconnectedDaemons(options);
      expect(options.failExecution).not.toHaveBeenCalled();

      options.now.mockReturnValue(BOOT + GRACE);
      await sweepDisconnectedDaemons(options);
      expect(options.failExecution).toHaveBeenCalledTimes(2);
    },
  );

  it("rechecks the daemon and its live connection before failing runs", async () => {
    const { daemon, options } = fixture();
    options.database.findDaemonById.mockResolvedValueOnce(daemon).mockResolvedValueOnce({
      ...daemon,
      disconnectedAt: new Date(options.now()),
    });
    await sweepDisconnectedDaemons(options);
    expect(options.failExecution).not.toHaveBeenCalled();

    options.hasConnection.mockReturnValueOnce(false).mockReturnValueOnce(true);
    await sweepDisconnectedDaemons(options);
    expect(options.failExecution).not.toHaveBeenCalled();
    expect(options.logger.warn).not.toHaveBeenCalled();
  });

  it("skips unassigned runs and missing daemons and continues after a failure", async () => {
    const { daemon, executions, options } = fixture();
    executions.set("unassigned", null);
    executions.set("missing", "missing");
    options.database.findDaemonById.mockImplementation(async (id) =>
      id === "daemon" ? daemon : undefined,
    );
    const error = new Error("write failed");
    options.failExecution.mockRejectedValueOnce(error);
    await sweepDisconnectedDaemons(options);

    expect(options.failExecution.mock.calls).toEqual([
      ["first", "daemon"],
      ["second", "daemon"],
    ]);
    expect(options.database.findDaemonById.mock.calls).toEqual([
      ["daemon"],
      ["daemon"],
      ["missing"],
    ]);
    expect(options.logger.error).toHaveBeenCalledExactlyOnceWith(
      { err: error, daemonId: "daemon", executionId: "first" },
      "failed to settle offline run",
    );
  });
});
