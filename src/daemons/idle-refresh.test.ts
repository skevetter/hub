import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { deriveAgentExecutionCompletionToken } from "../agent-executions/completion-token.js";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { idleRefreshInterval } from "./stream-event-budget.js";
import { IDLE_TIMEOUT_MS, turnEndFixture } from "./test-utils/turn-end-fixture.js";

const INTERVAL = idleRefreshInterval(IDLE_TIMEOUT_MS);

/** An execution whose idle clock is running: the daemon has reported its agent idle. */
async function idleExecution(options: { autoArchive?: boolean } = {}) {
  const organizationId = "org-idle-refresh";
  const database = await createTestDatabase({ organizationIds: [organizationId] });
  const fixture = await turnEndFixture({ database, organizationId, ...options });
  const { execution } = await fixture.dispatch();
  await fixture.deliver(fixture.events.status("idle"));
  return {
    fixture,
    database,
    id: execution.id,
    execution: () => fixture.execution(execution.id),
    say: () => fixture.deliver(fixture.events.text("still here")),
  };
}

describe("the idle deadline of a streaming agent", () => {
  it("writes once per interval, not once per event", async () => {
    const run = await idleExecution();
    const write = vi.spyOn(run.database, "setAgentExecutionIdleDeadline");
    for (let index = 0; index < 100; index += 1) {
      await run.say();
      await run.fixture.clock.advance(1_000);
    }
    assert.equal(write.mock.calls.length, Math.ceil((100 * 1_000) / INTERVAL));
    assert.equal((await run.execution()).status, "running");
    await run.fixture.lifecycle.stop();
  });

  it("times out a quiet agent no earlier than its timeout and at most an interval late", async () => {
    const run = await idleExecution();
    await run.say();
    await run.fixture.clock.advance(INTERVAL - 1);
    await run.say();
    await run.fixture.clock.advance(IDLE_TIMEOUT_MS);
    assert.equal((await run.execution()).status, "running");
    await run.fixture.clock.advance(1);
    assert.equal((await run.execution()).status, "failed");
    await run.fixture.lifecycle.stop();
  });

  it("still archives on the first timeline event after completion", async () => {
    const run = await idleExecution({ autoArchive: true });
    await run.fixture.deliver(run.fixture.events.turnCompleted());
    await run.fixture.lifecycle.completeAgentExecutionFromCallback(
      { executionId: run.id, token: deriveAgentExecutionCompletionToken("test-secret", run.id) },
      { deferHubAction: true },
    );
    // The daemon reports the finish call as completed in its next timeline event.
    await run.fixture.finishCall(run.id, "completed");
    await vi.waitFor(() => assert.deepEqual(run.fixture.controls, ["archive"]));
    await run.fixture.lifecycle.stop();
  });
});
