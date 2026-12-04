import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, describe, it, vi } from "vitest";
import type { RunStream } from "./index.js";
import {
  createStreamHarness,
  ORGANIZATION,
  StreamReader,
  streamRequest,
  type StreamHarness,
} from "./test-utils.js";

const STEP_FAILURE = "SENTINEL-STREAM-STEP-FAILURE";
const TURN_ERROR = "SENTINEL-STREAM-TURN-ERROR";
const TURN_CANCELED = "SENTINEL-STREAM-TURN-CANCELED";

function browserRequest(runId: string) {
  return new Request(`http://localhost/api/v1/runs/${runId}/events?organization=stream`, {
    headers: { cookie: "session=member", "x-request-id": "stream-request" },
  });
}

describe("run stream events by role", () => {
  let harness: StreamHarness;
  const services: RunStream[] = [];

  beforeAll(async () => {
    harness = await createStreamHarness("embedded");
  }, 120_000);
  afterAll(async () => {
    await harness?.close();
  }, 120_000);
  afterEach(async () => {
    for (const service of services.splice(0)) await service.beginShutdown();
    vi.useRealTimers();
    await runtime().query("update member set role = 'member' where id = 'stream-member-row'");
  });

  function runtime() {
    assert.ok(harness.runtime);
    return harness.runtime;
  }

  async function runWithFailures() {
    const run = await harness.createRun(["build"]);
    const events = [
      { kind: "step_finished", data: { status: "failed", durationMs: 5, failure: STEP_FAILURE } },
      { kind: "turn_failed", data: { error: TURN_ERROR } },
      { kind: "turn_canceled", data: { reason: TURN_CANCELED } },
    ] as const;
    for (const { kind, data } of events) {
      const result = await harness.database.appendRunTimelineEvent({
        triggerRunId: run.id,
        organizationId: ORGANIZATION,
        kind,
        stepId: "build",
        origin: "captured",
        at: new Date(),
        data,
        maxEvents: 5000,
      });
      assert.ok(result && "seq" in result);
    }
    return run;
  }

  async function received(request: Request, runId: string) {
    const service = harness.stream();
    services.push(service);
    const reader = new StreamReader(await service.handle(request, runId));
    await reader.event("step_finished");
    await reader.event("turn_failed");
    await reader.event("turn_canceled");
    const { text } = reader;
    await reader.cancel();
    return text;
  }

  it("sends a member fixed failure sentences and a manager or key the stored text", async () => {
    const run = await runWithFailures();

    const member = await received(browserRequest(run.id), run.id);
    assert.doesNotMatch(member, new RegExp(`${STEP_FAILURE}|${TURN_ERROR}|${TURN_CANCELED}`, "u"));
    assert.match(member, /"failure":"the run failed"/u);
    assert.match(member, /"error":"the agent run failed"/u);
    assert.match(member, /"reason":"the turn was canceled"/u);

    const key = await received(streamRequest(run.id, harness.key), run.id);
    assert.match(key, new RegExp(STEP_FAILURE, "u"));
    assert.match(key, new RegExp(TURN_ERROR, "u"));
    assert.match(key, new RegExp(TURN_CANCELED, "u"));

    await runtime().query("update member set role = 'admin' where id = 'stream-member-row'");
    const admin = await received(browserRequest(run.id), run.id);
    assert.match(admin, new RegExp(STEP_FAILURE, "u"));
    assert.match(admin, new RegExp(TURN_ERROR, "u"));
    assert.match(admin, new RegExp(TURN_CANCELED, "u"));
  });

  it("ends a stream opened by a manager once the viewer is demoted", async () => {
    const run = await harness.createRun(["build"]);
    await runtime().query("update member set role = 'admin' where id = 'stream-member-row'");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const service = harness.stream();
    services.push(service);
    const reader = new StreamReader(await service.handle(browserRequest(run.id), run.id));
    await reader.event("status");
    await runtime().query("update member set role = 'member' where id = 'stream-member-row'");
    for (let tick = 0; tick < 30; tick++) await vi.advanceTimersByTimeAsync(2000);
    assert.deepEqual((await reader.event("error")).data, { code: "unauthorized" });
    await reader.all();
    assert.equal(service.activeStreamCount(), 0);
  });
});
