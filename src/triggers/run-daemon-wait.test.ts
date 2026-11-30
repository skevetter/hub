import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { readRunDaemonWait, type DaemonWaitReader } from "./run-daemon-wait.js";

const DAEMON_ID = "00000000-0000-4000-8000-0000000000d1";
const DISCONNECTED = new Date("2026-11-20T18:00:00.000Z");

type Daemon = NonNullable<Awaited<ReturnType<DaemonWaitReader["findDaemonById"]>>>;
type Execution = Parameters<typeof readRunDaemonWait>[1][number];

function running(overrides: Partial<NonNullable<Execution>> = {}): Execution {
  return { status: "running", daemonId: DAEMON_ID, ...overrides };
}

function reader(daemon: Omit<Daemon, "slug">): DaemonWaitReader {
  return { findDaemonById: async () => ({ slug: "build-studio", ...daemon }) };
}

const offline = { presence: "offline", disconnectedAt: DISCONNECTED } as const;

describe("readRunDaemonWait", () => {
  it("reports the daemon and when it went offline", async () => {
    const wait = await readRunDaemonWait(reader(offline), [undefined, running()]);
    assert.deepEqual(wait, { daemonSlug: "build-studio", since: DISCONNECTED.toISOString() });
  });

  it("reports nothing while the daemon is connected", async () => {
    const connected = reader({ presence: "connected", disconnectedAt: null });
    assert.equal(await readRunDaemonWait(connected, [running()]), undefined);
  });

  it("ignores finished steps, steps without a daemon, and a daemon that never disconnected", async () => {
    const finished = [running({ status: "succeeded" }), running({ status: "failed" })];
    assert.equal(await readRunDaemonWait(reader(offline), finished), undefined);
    assert.equal(
      await readRunDaemonWait(reader(offline), [running({ daemonId: null })]),
      undefined,
    );
    const neverConnected = reader({ presence: "offline", disconnectedAt: null });
    assert.equal(await readRunDaemonWait(neverConnected, [running()]), undefined);
  });
});
