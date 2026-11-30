import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { readRunDaemonWait, type DaemonWaitReader } from "./run-daemon-wait.js";

const RUN_ID = "00000000-0000-4000-8000-000000000001";
const DAEMON_ID = "00000000-0000-4000-8000-0000000000d1";
const DISCONNECTED = new Date("2026-11-20T18:00:00.000Z");

type Daemon = Awaited<ReturnType<DaemonWaitReader["findDaemonById"]>>;

function execution(overrides: { runId?: string; daemonId?: string | null }) {
  return {
    daemonId: overrides.daemonId === undefined ? DAEMON_ID : overrides.daemonId,
    launchIntent: { triggerRunId: overrides.runId ?? RUN_ID },
  };
}

function database(
  executions: ReturnType<typeof execution>[],
  daemon: Omit<NonNullable<Daemon>, "slug">,
): DaemonWaitReader {
  return {
    findPendingAgentExecutions: async () => executions,
    findDaemonById: async () => ({ slug: "build-studio", ...daemon }),
  };
}

describe("readRunDaemonWait", () => {
  it("reports the daemon and when it went offline", async () => {
    const wait = await readRunDaemonWait(
      database([execution({})], { presence: "offline", disconnectedAt: DISCONNECTED }),
      RUN_ID,
    );
    assert.deepEqual(wait, { daemonSlug: "build-studio", since: DISCONNECTED.toISOString() });
  });

  it("reports nothing while the daemon is connected", async () => {
    const connected = database([execution({})], { presence: "connected", disconnectedAt: null });
    assert.equal(await readRunDaemonWait(connected, RUN_ID), undefined);
  });

  it("ignores other runs, executions without a daemon, and a daemon that never disconnected", async () => {
    const offline = { presence: "offline", disconnectedAt: DISCONNECTED } as const;
    const other = database([execution({ runId: "another-run" })], offline);
    assert.equal(await readRunDaemonWait(other, RUN_ID), undefined);
    const unassigned = database([execution({ daemonId: null })], offline);
    assert.equal(await readRunDaemonWait(unassigned, RUN_ID), undefined);
    const neverConnected = database([execution({})], { presence: "offline", disconnectedAt: null });
    assert.equal(await readRunDaemonWait(neverConnected, RUN_ID), undefined);
  });
});
