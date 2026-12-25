import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { turnEndFixture } from "./test-utils/turn-end-fixture.js";

const ORGANIZATION = "org-timeout-report";

describe("a step the engine times out", () => {
  it("keeps what the agent had said on the step", async () => {
    const database = await createTestDatabase({ organizationIds: [ORGANIZATION] });
    const fixture = await turnEndFixture({
      database,
      organizationId: ORGANIZATION,
      workflow: true,
    });
    try {
      const { execution } = await fixture.dispatch();
      await fixture.deliver(fixture.events.text("add() returns 2.", "message-1"));
      const deadline = (await fixture.execution(execution.id)).deadlineAt;
      assert.ok(deadline);
      const later = new Date(deadline.getTime() + 1_000);

      const [recovery] = await database.recoverWorkflowDeadlines(later);
      assert.ok(recovery);
      await fixture.lifecycle.recoverWorkflowDeadlineExecutions(recovery.executionIds);

      assert.equal((await fixture.execution(execution.id)).status, "failed");
      const steps = await database.listWorkflowStepRunsForTriggerRun(recovery.triggerRunId);
      assert.deepEqual(steps[0]?.output, {
        status: "failed",
        reason: "step_hard_timeout",
        report: "add() returns 2.",
      });
    } finally {
      await fixture.lifecycle.stop();
    }
  });
});
