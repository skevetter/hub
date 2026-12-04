import { describe, expect, it, vi } from "vitest";
import type { DaemonRecord } from "../db/types.js";
import { holdsPeerConnection, peerSeenSince } from "./disconnect-grace.js";
import { DisconnectSweep, type Outage } from "./disconnect-sweep.js";

const MINUTE = 60_000;
const GRACE = 15 * MINUTE;
const START = 1_000 * MINUTE;

type Presence = Pick<DaemonRecord, "presence" | "disconnectedAt" | "lastSeenAt">;

const connectedRow = (): Presence => ({
  presence: "connected",
  disconnectedAt: null,
  lastSeenAt: new Date(START),
});

function fixture(daemonPresence: Presence = connectedRow()) {
  const executions = new Map<string, string | null>([
    ["first", "daemon"],
    ["second", "daemon"],
  ]);
  const clock = { now: START };
  const daemon = { ...daemonPresence };
  const database = {
    findPendingAgentExecutions: vi.fn(async () =>
      Array.from(executions, ([id, daemonId]) => ({ id, daemonId })),
    ),
    findDaemonById: vi.fn<(id: string) => Promise<Presence | undefined>>(async () => daemon),
  };
  const hasConnection = vi.fn<(id: string) => boolean>(() => false);
  const epoch = { value: 0 };
  const failExecution = vi.fn(async (id: string, _outage: Outage) => {
    executions.delete(id);
  });
  const logger = { warn: vi.fn(), error: vi.fn() };
  const timers: Array<() => Promise<void>> = [];
  const options = {
    database,
    hasConnection,
    holdsPeerConnection: vi.fn<(daemonId: string, daemon: Presence) => boolean>(() => false),
    usableEpoch: () => epoch.value,
    failExecution,
    graceMs: GRACE,
    now: () => clock.now,
    logger,
    schedule: vi.fn((callback: () => Promise<void>) => {
      timers.push(callback);
      return () => undefined;
    }),
  };
  return { executions, daemon, clock, epoch, timers, options, sweep: new DisconnectSweep(options) };
}

describe("disconnected daemon sweep", () => {
  it("starts the grace at the first sweep that sees the daemon without a connection", async () => {
    const { clock, options, sweep } = fixture();
    await sweep.sweep();
    clock.now = START + GRACE - 1;
    await sweep.sweep();
    expect(options.failExecution).not.toHaveBeenCalled();
    expect(options.logger.warn).not.toHaveBeenCalled();

    clock.now = START + GRACE;
    await sweep.sweep();
    expect(options.failExecution).toHaveBeenCalledTimes(2);
  });

  it("fails both runs once and logs one warning for the daemon", async () => {
    const { clock, options, sweep } = fixture();
    await sweep.sweep();
    clock.now = START + GRACE + MINUTE;
    await sweep.sweep();
    await sweep.sweep();
    expect(options.failExecution.mock.calls).toEqual([
      ["first", { daemonId: "daemon", epoch: 0 }],
      ["second", { daemonId: "daemon", epoch: 0 }],
    ]);
    expect(options.logger.warn).toHaveBeenCalledExactlyOnceWith(
      { daemonId: "daemon", executionCount: 2, offlineMinutes: 16 },
      "failing runs whose daemon stayed offline past the grace period",
    );
  });

  it("does not count an old stored outage from before this process saw it", async () => {
    const { clock, daemon, options, sweep } = fixture();
    daemon.presence = "offline";
    daemon.disconnectedAt = new Date(START - 2 * GRACE);
    await sweep.sweep();
    expect(options.failExecution).not.toHaveBeenCalled();

    clock.now = START + GRACE;
    await sweep.sweep();
    expect(options.failExecution).toHaveBeenCalledTimes(2);
  });

  it("starts at a stored disconnect that is later than the first observation", async () => {
    const { clock, daemon, options, sweep } = fixture();
    await sweep.sweep();
    daemon.presence = "offline";
    daemon.disconnectedAt = new Date(START + 10 * MINUTE);
    clock.now = START + GRACE;
    await sweep.sweep();
    expect(options.failExecution).not.toHaveBeenCalled();

    clock.now = START + 10 * MINUTE + GRACE;
    await sweep.sweep();
    expect(options.failExecution).toHaveBeenCalledTimes(2);
  });

  it("restarts the grace when a connection is seen", async () => {
    const { clock, options, sweep } = fixture();
    await sweep.sweep();
    clock.now = START + 5 * MINUTE;
    options.hasConnection.mockReturnValue(true);
    await sweep.sweep();
    options.hasConnection.mockReturnValue(false);
    clock.now = START + 6 * MINUTE;
    await sweep.sweep();

    clock.now = START + GRACE + 5 * MINUTE;
    await sweep.sweep();
    expect(options.failExecution).not.toHaveBeenCalled();
    clock.now = START + GRACE + 6 * MINUTE;
    await sweep.sweep();
    expect(options.failExecution).toHaveBeenCalledTimes(2);
  });

  it("forgets daemons that no longer have pending runs", async () => {
    const { clock, executions, options, sweep } = fixture();
    await sweep.sweep();
    const held = new Map(executions);
    executions.clear();
    clock.now = START + 10 * MINUTE;
    await sweep.sweep();
    for (const [id, daemonId] of held) executions.set(id, daemonId);

    clock.now = START + GRACE;
    await sweep.sweep();
    expect(options.failExecution).not.toHaveBeenCalled();
  });

  it("re-checks the daemon before each run so a reconnect after the first check saves them", async () => {
    const { clock, options, sweep } = fixture();
    await sweep.sweep();
    clock.now = START + GRACE;
    options.hasConnection.mockReturnValueOnce(false).mockReturnValue(true);
    await sweep.sweep();
    expect(options.logger.warn).toHaveBeenCalledOnce();
    expect(options.failExecution).not.toHaveBeenCalled();
  });

  it("skips unassigned runs and missing daemons and continues after a failure", async () => {
    const { clock, executions, options, sweep } = fixture();
    executions.set("unassigned", null);
    executions.set("missing", "missing");
    options.database.findDaemonById.mockImplementation(async (id) =>
      id === "daemon" ? connectedRow() : undefined,
    );
    const error = new Error("write failed");
    options.failExecution.mockRejectedValueOnce(error);
    await sweep.sweep();
    clock.now = START + GRACE;
    await sweep.sweep();

    expect(options.failExecution.mock.calls).toEqual([
      ["first", { daemonId: "daemon", epoch: 0 }],
      ["second", { daemonId: "daemon", epoch: 0 }],
    ]);
    expect(options.logger.error).toHaveBeenCalledExactlyOnceWith(
      { err: error, daemonId: "daemon", executionId: "first" },
      "failed to settle offline run",
    );
  });

  it("settles runs together so one held run does not delay the others", async () => {
    const { clock, options, sweep } = fixture();
    await sweep.sweep();
    clock.now = START + GRACE;
    options.failExecution.mockImplementationOnce(() => new Promise<void>(() => undefined));
    const held = sweep.sweep();
    await vi.waitFor(() => expect(options.failExecution).toHaveBeenCalledTimes(2));
    void held;
  });

  it("reschedules after a sweep ends and drains a running sweep on stop", async () => {
    const { timers, options, sweep } = fixture();
    sweep.start();
    sweep.start();
    expect(timers).toHaveLength(1);

    let release = () => {};
    options.database.findPendingAgentExecutions.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve([]))),
    );
    const firing = timers[0]?.();
    await vi.waitFor(() => expect(options.database.findPendingAgentExecutions).toHaveBeenCalled());
    expect(timers).toHaveLength(1);

    let stopped = false;
    const stopping = sweep.stop().then(() => (stopped = true));
    await Promise.resolve();
    expect(stopped).toBe(false);
    release();
    await Promise.all([firing, stopping]);
    expect(stopped).toBe(true);
    expect(timers).toHaveLength(1);
  });

  it("restarts the grace when the daemon became usable and dropped between sweeps", async () => {
    const { clock, epoch, options, sweep } = fixture();
    await sweep.sweep();
    clock.now = START + GRACE - MINUTE;
    epoch.value += 1;
    clock.now = START + GRACE;
    await sweep.sweep();
    expect(options.failExecution).not.toHaveBeenCalled();

    clock.now = START + 2 * GRACE;
    await sweep.sweep();
    expect(options.failExecution).toHaveBeenCalledTimes(2);
    expect(options.failExecution.mock.calls[0]?.[1]).toEqual({ daemonId: "daemon", epoch: 1 });
  });

  it("skips a run when the daemon became usable during its own check", async () => {
    const { clock, epoch, options, sweep } = fixture();
    await sweep.sweep();
    clock.now = START + GRACE;
    let first = true;
    options.database.findDaemonById.mockImplementation(async () => {
      if (!first) epoch.value += 1;
      first = false;
      return { presence: "offline", disconnectedAt: new Date(START), lastSeenAt: new Date(START) };
    });
    await sweep.sweep();
    expect(options.failExecution).not.toHaveBeenCalled();
  });

  it("does not fail runs after stop, even if a check was already running", async () => {
    const { clock, options, sweep } = fixture();
    await sweep.sweep();
    clock.now = START + GRACE;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let checks = 0;
    options.database.findDaemonById.mockImplementation(async () => {
      checks += 1;
      if (checks > 1) await gate;
      return connectedRow();
    });
    const running = sweep.sweep();
    await vi.waitFor(() => expect(checks).toBe(3));
    const stopping = sweep.stop();
    release();
    await Promise.all([running, stopping]);
    expect(options.failExecution).not.toHaveBeenCalled();
  });

  it("logs a failed sweep and keeps running", async () => {
    const { timers, options, sweep } = fixture();
    const error = new Error("database down");
    options.database.findPendingAgentExecutions.mockRejectedValueOnce(error);
    sweep.start();
    await timers[0]?.();
    expect(options.logger.error).toHaveBeenCalledExactlyOnceWith(
      { err: error },
      "disconnect sweep failed",
    );
    expect(timers).toHaveLength(2);
  });

  it("never fails runs while a peer Hub holds the daemon, and restarts the grace when it lets go", async () => {
    const { clock, options, sweep } = fixture();
    options.holdsPeerConnection.mockReturnValue(true);
    await sweep.sweep();
    clock.now = START + 3 * GRACE;
    await sweep.sweep();
    expect(options.failExecution).not.toHaveBeenCalled();
    expect(options.logger.warn).not.toHaveBeenCalled();

    options.holdsPeerConnection.mockReturnValue(false);
    await sweep.sweep();
    clock.now = START + 4 * GRACE - 1;
    await sweep.sweep();
    expect(options.failExecution).not.toHaveBeenCalled();
    clock.now = START + 4 * GRACE;
    await sweep.sweep();
    expect(options.failExecution).toHaveBeenCalledTimes(2);
  });

  it("skips a run when a peer takes the daemon during its own check", async () => {
    const { clock, options, sweep } = fixture();
    await sweep.sweep();
    clock.now = START + GRACE;
    options.holdsPeerConnection.mockReturnValueOnce(false).mockReturnValue(true);
    await sweep.sweep();
    expect(options.logger.warn).toHaveBeenCalledOnce();
    expect(options.failExecution).not.toHaveBeenCalled();
  });
});

describe("two Hub machines sharing one database", () => {
  function twoHubs(daemon: Presence) {
    const clock = { now: START };
    const executions = new Map([["run", "daemon"]]);
    const database = {
      findPendingAgentExecutions: async () =>
        Array.from(executions, ([id, daemonId]) => ({ id, daemonId })),
      findDaemonById: async () => daemon,
    };
    const hub = (holdsSocket: boolean) => {
      const startedAt = START;
      const failExecution = vi.fn(async (id: string, _outage: Outage) => {
        executions.delete(id);
      });
      const sweep = new DisconnectSweep({
        database,
        hasConnection: () => holdsSocket,
        holdsPeerConnection: (_id, row) =>
          !holdsSocket && holdsPeerConnection(row, peerSeenSince(startedAt, clock.now)),
        usableEpoch: () => 0,
        failExecution,
        graceMs: GRACE,
        now: () => clock.now,
        logger: { warn: vi.fn(), error: vi.fn() },
        schedule: () => () => undefined,
      });
      return { sweep, failExecution };
    };
    return { clock, hubA: hub(true), hubB: hub(false) };
  }

  it("leaves a daemon connected to Hub A alone when Hub B sweeps past the grace period", async () => {
    const daemon = connectedRow();
    const { clock, hubA, hubB } = twoHubs(daemon);
    for (let minute = 0; minute <= 3 * 15; minute += 1) {
      clock.now = START + minute * MINUTE;
      daemon.lastSeenAt = new Date(clock.now);
      await hubA.sweep.sweep();
      await hubB.sweep.sweep();
    }
    expect(hubA.failExecution).not.toHaveBeenCalled();
    expect(hubB.failExecution).not.toHaveBeenCalled();
  });

  it("fails the runs once Hub A stops refreshing the row and the grace period passes", async () => {
    const daemon = connectedRow();
    const { clock, hubB } = twoHubs(daemon);
    clock.now = START + MINUTE;
    daemon.lastSeenAt = new Date(clock.now);
    await hubB.sweep.sweep();

    const lastRefresh = clock.now;
    clock.now = lastRefresh + 4 * MINUTE;
    await hubB.sweep.sweep();
    clock.now = lastRefresh + 4 * MINUTE + GRACE - 1;
    await hubB.sweep.sweep();
    expect(hubB.failExecution).not.toHaveBeenCalled();

    clock.now = lastRefresh + 4 * MINUTE + GRACE;
    await hubB.sweep.sweep();
    expect(hubB.failExecution).toHaveBeenCalledOnce();
  });

  it("treats a connected row from before this process started as no evidence", async () => {
    const daemon: Presence = { ...connectedRow(), lastSeenAt: new Date(START - MINUTE) };
    const { clock, hubB } = twoHubs(daemon);
    await hubB.sweep.sweep();
    clock.now = START + GRACE;
    await hubB.sweep.sweep();
    expect(hubB.failExecution).toHaveBeenCalledOnce();
  });
});
