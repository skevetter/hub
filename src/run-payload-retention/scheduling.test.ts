import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { logger } from "../logger.js";
import { createStreamHarness, streamRequest } from "../run-stream/test-utils.js";
import { RunPayloadRetention } from "./index.js";

const NOW = new Date("2026-11-18T00:00:00Z");
const MARKER = "raw-sentinel-memory";

it("keeps retry logs free of database diagnostics and lets shutdown cancel the scheduled retry", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  const scan = vi.fn().mockRejectedValue(new Error(MARKER));
  const expire = vi.fn();
  const retention = new RunPayloadRetention(
    {
      scanRunPayloads: scan,
      scanUnknownTemporaryCredentials: vi.fn().mockResolvedValue([]),
      backfillTemporaryCredentialFact: vi.fn(),
      expireRunPayloadChunk: expire,
      scanAuxiliaryPayloads: vi.fn(),
      expireLaunchIntent: vi.fn(),
      reduceSessionOptions: vi.fn(),
      scanReceiptPayloads: vi.fn(),
      expireReceiptPayload: vi.fn(),
      scanGitHubSyncPayloads: vi.fn(),
      expireGitHubSyncPayload: vi.fn(),
      scanGitHubCursorDiagnostics: vi.fn(),
      expireGitHubCursorDiagnostic: vi.fn(),
    },
    {
      mode: "count",
      retentionDays: 30,
      maxRunsPerPass: 50,
    },
  );
  try {
    retention.start();
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(scan.mock.calls.length, 1);
    assert.equal(warn.mock.calls.length, 1);
    assert.doesNotMatch(JSON.stringify(warn.mock.calls), /raw-sentinel-memory/u);
    await retention.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(scan.mock.calls.length, 1);
    assert.equal(expire.mock.calls.length, 0);
  } finally {
    await retention.stop();
    warn.mockRestore();
    vi.useRealTimers();
  }
});

it("returns the existing SSE 410 on initial open and reconnect after payload expiry", async () => {
  const harness = await createStreamHarness("memory");
  const stream = harness.stream({ retentionDays: 365 });
  try {
    const run = await harness.createRun();
    const completed = await harness.database.succeedTriggerRun(run.id);
    assert.ok(completed?.run.completedAt);
    const at = completed.run.completedAt;
    const claim = await harness.database.claimPendingWorkflowRunTerminalNotification(at, 1000);
    assert.ok(claim);
    await harness.database.markWorkflowRunTerminalNotificationDelivered(
      run.id,
      claim.terminalNotificationGeneration,
      at,
      null,
    );
    const cutoff = new Date(at.getTime() + 1);
    assert.equal(await harness.database.expireRunPayloadChunk(run.id, cutoff, cutoff), "expiring");
    for (const lastEventId of [undefined, "1"]) {
      const request = streamRequest(run.id, harness.key);
      if (lastEventId !== undefined) request.headers.set("last-event-id", lastEventId);
      const response = await stream.handle(request, run.id);
      assert.equal(response.status, 410);
      assert.match(await response.text(), /timeline_expired/u);
    }
  } finally {
    await stream.beginShutdown();
    await harness.close();
  }
});

it("paces receipt pages, repeats hourly and starts no scans in off mode", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const database = await createTestDatabase();
  const scan = vi
    .spyOn(database, "scanReceiptPayloads")
    .mockImplementation(async (after, _cutoff, _limit, state) =>
      after === null && state === "intact"
        ? { candidates: [], nextCursor: "lifecycle-copy" }
        : { candidates: [], nextCursor: null },
    );
  const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
  const settings = { retentionDays: 30, maxRunsPerPass: 1 };
  const off = new RunPayloadRetention(database, { ...settings, mode: "off" });
  const sweep = new RunPayloadRetention(database, { ...settings, mode: "on" });
  try {
    off.start();
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(scan.mock.calls.length, 0);
    sweep.start();
    await vi.advanceTimersByTimeAsync(249);
    assert.equal(scan.mock.calls.length, 2);
    assert.equal(info.mock.calls.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(scan.mock.calls.length, 3);
    assert.equal(info.mock.calls.length, 1);
    await vi.advanceTimersByTimeAsync(60 * 60_000 - 1);
    assert.equal(scan.mock.calls.length, 3);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(scan.mock.calls.length, 5);
    await sweep.stop();
    await vi.advanceTimersByTimeAsync(250);
    assert.equal(scan.mock.calls.length, 5);
  } finally {
    await off.stop();
    await sweep.stop();
    info.mockRestore();
    vi.useRealTimers();
  }
});
