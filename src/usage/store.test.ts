import assert from "node:assert/strict";
import { expect, test } from "vitest";
import { UsageRecorder } from "../daemons/usage-recorder.js";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { seedRun } from "../db/test-utils/seed-run.js";

const someTime: unknown = expect.any(String);

test("keeps what an agent reports on its execution and totals its runs", async () => {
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

  expect(await database.agentUsage.runsSince("org-usage", since)).toEqual([
    {
      projectId,
      triggerName: "seeded",
      runs: 1,
      didNotFinish: 0,
      agentRuns: 1,
      lastRunAt: someTime,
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
  expect(await database.agentUsage.runsSince("org-usage", since)).toEqual([
    {
      projectId,
      triggerName: "seeded",
      runs: 1,
      didNotFinish: 0,
      agentRuns: 1,
      lastRunAt: someTime,
      runsWithoutCost: 0,
      inputTokens: 1200,
      cachedInputTokens: 800,
      outputTokens: 90,
      costUsd: 0.07,
    },
  ]);
  expect(await database.agentUsage.runsSince("org-other", since)).toEqual([]);
});

test("counts a run with no agent step, without a cost and not as a missing one", async () => {
  const database = await createTestDatabase();
  const { projectId, runId } = await seedRun(database, "org-scripts");
  await testDatabaseRuntime(database).query(
    "update trigger_runs set status = 'timed_out' where id = $1",
    [runId],
  );
  await testDatabaseRuntime(database).query(
    "delete from workflow_step_runs where trigger_run_id = $1",
    [runId],
  );

  expect(await database.agentUsage.runsSince("org-scripts", new Date(0))).toEqual([
    {
      projectId,
      triggerName: "seeded",
      runs: 1,
      didNotFinish: 1,
      agentRuns: 0,
      lastRunAt: someTime,
      runsWithoutCost: 0,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      costUsd: null,
    },
  ]);
  expect(await database.agentUsage.runsSince("org-scripts", new Date(Date.now() + 60_000))).toEqual(
    [],
  );
});
