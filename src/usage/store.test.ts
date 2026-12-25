import assert from "node:assert/strict";
import { expect, test } from "vitest";
import { UsageRecorder } from "../daemons/usage-recorder.js";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { seedRun } from "../db/test-utils/seed-run.js";

test("keeps what an agent reports on its execution and totals it by trigger", async () => {
  const database = await createTestDatabase();
  const { projectId, revisionId, runId } = await seedRun(database, "org-usage");
  const [step] = await database.listWorkflowStepRunsForTriggerRun(runId);
  assert(step);
  const execution = await database.insertAgentExecution({
    organizationId: "org-usage",
    projectId,
    machineId: null,
    triggerContext: null,
    outputContext: null,
    configurationRevisionId: revisionId,
    workflowStepRunId: step.id,
  });
  await database.linkWorkflowStepRunExecution(step.id, execution.id);
  const since = new Date(Date.now() - 60_000);

  expect(await database.agentUsage.byTrigger("org-usage", since)).toEqual([
    {
      triggerName: "seeded",
      runs: 1,
      runsWithoutCost: 1,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      costUsd: null,
    },
  ]);

  const errors: unknown[] = [];
  const recorder = new UsageRecorder(database, (error) => errors.push(error));
  const usage = { inputTokens: 1200, cachedInputTokens: 800, outputTokens: 90, totalCostUsd: 0.07 };
  recorder.observe(execution.id, { kind: "turn_ended", provider: "claude", usage });
  await recorder.settled(execution.id);

  expect(errors).toEqual([]);
  expect((await database.findAgentExecutionById(execution.id))?.usage).toMatchObject({
    inputTokens: 1200,
    costUsd: 0.07,
  });
  expect(await database.agentUsage.byTrigger("org-usage", since)).toEqual([
    {
      triggerName: "seeded",
      runs: 1,
      runsWithoutCost: 0,
      inputTokens: 1200,
      cachedInputTokens: 800,
      outputTokens: 90,
      costUsd: 0.07,
    },
  ]);
  expect(await database.agentUsage.byTrigger("org-other", since)).toEqual([]);
});
