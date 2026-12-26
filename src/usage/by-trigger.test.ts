import { expect, test } from "vitest";
import { usageByTrigger } from "./by-trigger.js";
import type { RunUsageRecord } from "./store.js";

const row = (projectId: string, triggerName: string, costUsd: number | null): RunUsageRecord => ({
  projectId,
  triggerName,
  runs: 2,
  didNotFinish: 1,
  agentRuns: 2,
  lastRunAt: "2026-12-20T00:00:00.000Z",
  runsWithoutCost: costUsd === null ? 2 : 0,
  inputTokens: null,
  cachedInputTokens: null,
  outputTokens: null,
  costUsd,
});

const trigger = (id: string, name: string) => ({
  id,
  name,
  organizationId: "org",
  runtimeProjectId: `project-of-${id}`,
});

const database = {
  listOrganizationTriggers: async () => [],
  listDeletedOrganizationTriggers: async () => [
    trigger("gone", "deploy"),
    trigger("again", "nightly"),
  ],
  findOrganizationTriggerMigrationRevision: async () => undefined,
};

test("groups runs by the trigger which owns them, costliest first", async () => {
  const usage = await usageByTrigger(database, "org", [
    row("project-of-gone", "deploy", 0.5),
    row("project-of-gone", "deploy-renamed", 1),
    row("project-of-again", "nightly", null),
    row("old-project", "unowned", 2),
  ]);

  expect(
    usage.map(({ triggerId, triggerName, deleted, runs, didNotFinish, costUsd }) => ({
      triggerId,
      deleted,
      triggerName,
      runs,
      didNotFinish,
      costUsd,
    })),
  ).toEqual([
    {
      triggerId: null,
      triggerName: "unowned",
      deleted: true,
      runs: 2,
      didNotFinish: 1,
      costUsd: 2,
    },
    {
      triggerId: "gone",
      triggerName: "deploy",
      deleted: true,
      runs: 4,
      didNotFinish: 2,
      costUsd: 1.5,
    },
    {
      triggerId: "again",
      triggerName: "nightly",
      deleted: true,
      runs: 2,
      didNotFinish: 1,
      costUsd: null,
    },
  ]);
});
