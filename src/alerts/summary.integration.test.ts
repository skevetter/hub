import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import {
  seedTerminalNotification,
  TERMINAL_TEST_ORG,
} from "../db/test-utils/terminal-notification.js";
import { summaryText } from "./message.js";
import { AlertNotifier } from "./notifier.js";
import type { Alert } from "./send.js";
import { nextSummaryAt, type DailySummary, type SummarySettings } from "./summary.js";

const ORGANIZATION = TERMINAL_TEST_ORG;
const HOOK = { type: "webhook" as const, url: "https://hooks.example.com/T0/secret" };
const HOUR = 60 * 60_000;
const EIGHT: SummarySettings = { enabled: true, time: "08:00", timezone: "UTC" };
const DUE = new Date("2030-03-02T08:00:00Z");

async function setup() {
  const database = await createTestDatabase({ organizationIds: [ORGANIZATION] });
  const runtime = testDatabaseRuntime(database);
  const sent: Alert[] = [];
  let now = DUE;
  const notifier = () =>
    new AlertNotifier({
      store: database.alerts,
      baseUrl: "https://hub.example.com",
      now: () => now,
      send: async (alert) => {
        sent.push(alert);
      },
    });
  return {
    database,
    runtime,
    sent,
    notifier,
    at: (time: Date) => {
      now = time;
    },
    turnOn: async () => {
      // Alerts turned on long after the seeded runs, so only the summary is sent.
      await database.alerts.saveDestination(ORGANIZATION, HOOK, new Date("2031-01-01T00:00:00Z"));
      await database.alerts.saveSummarySettings(ORGANIZATION, EIGHT, DUE);
    },
    run: async (status: string, costUsd: number | null) => {
      const runId = await seedTerminalNotification(database, new Date(DUE.getTime() - HOUR));
      await runtime.query("update trigger_runs set status = $2, created_at = $3 where id = $1", [
        runId,
        status,
        new Date(DUE.getTime() - HOUR),
      ]);
      const { rows } = await runtime.query<{ id: string }>(
        `insert into agent_executions (id, organization_id, project_id, configuration_revision_id, status, usage)
         select gen_random_uuid(), organization_id, project_id, configuration_revision_id, 'succeeded', $2::jsonb
           from trigger_runs where id = $1
         returning id`,
        [runId, JSON.stringify(costUsd === null ? {} : { costUsd })],
      );
      await runtime.query(
        "update workflow_step_runs set agent_execution_id = $2 where trigger_run_id = $1",
        [runId, rows[0]?.id],
      );
    },
  };
}

const EMPTY: DailySummary = {
  runs: { total: 0, finished: 0, didNotFinish: 0, rejected: 0, canceled: 0, running: 0 },
  testRuns: 0,
  costUsd: 0,
  runsWithoutCost: 0,
  didNotFinish: [],
  topSpend: [],
  approvalsWaiting: 0,
  pausedTriggers: [],
  daemons: [],
};

describe("daily summary message", () => {
  it("says there were no runs and leaves out what has nothing to say", () => {
    assert.equal(summaryText(EMPTY, "Acme"), "Paseo Hub, last 24 hours (Acme)\nNo runs.");
  });

  it("reports a mixed day", () => {
    const text = summaryText(
      {
        runs: { total: 41, finished: 36, didNotFinish: 4, rejected: 1, canceled: 0, running: 0 },
        testRuns: 3,
        costUsd: 7.82,
        runsWithoutCost: 5,
        didNotFinish: [{ trigger: "fix-ci", runs: 3 }],
        topSpend: [{ trigger: "review", runs: 22, costUsd: 4.1 }],
        approvalsWaiting: 1,
        pausedTriggers: ["weekly"],
        daemons: [
          { name: "a", online: true, offlineSince: null },
          { name: "b", online: false, offlineSince: "2030-03-01T23:00:00.000Z" },
        ],
      },
      "Acme",
      DUE,
    );
    assert.equal(
      text,
      [
        "Paseo Hub, last 24 hours (Acme)",
        "41 runs: 36 finished, 4 did not finish, 1 rejected. 3 test runs. $7.82 (5 runs reported no cost).",
        "Did not finish: fix-ci (3)",
        "Needs you: 1 approval waiting, 1 trigger paused (weekly)",
        "Daemons: a online, b offline 9h",
        "Top spend: review $4.10 (22 runs)",
      ].join("\n"),
    );
  });
});

describe("daily summary time", () => {
  it("keeps the local time across a daylight saving change", () => {
    const settings = { ...EIGHT, timezone: "America/Chicago" };
    const before = nextSummaryAt(settings, new Date("2030-03-09T00:00:00Z"));
    assert.equal(before.toISOString(), "2030-03-09T14:00:00.000Z");
    assert.equal(nextSummaryAt(settings, before).toISOString(), "2030-03-10T13:00:00.000Z");
  });
});

describe("daily summary delivery", () => {
  it("sends the day's runs and cost once, even with two notifiers", async () => {
    const { sent, notifier, turnOn, run, at } = await setup();
    await run("succeeded", 1.5);
    await run("failed", null);
    await turnOn();
    at(new Date(DUE.getTime() - 1));
    await notifier().runOnce();
    assert.equal(sent.length, 0);

    at(DUE);
    await Promise.all([notifier().runOnce(), notifier().runOnce()]);
    await notifier().runOnce();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.message.url, `https://hub.example.com/o/${ORGANIZATION}/activity`);
    assert.match(
      sent[0]?.message.text ?? "",
      /\n2 runs: 1 finished, 1 did not finish\. \$1\.50 \(1 run reported no cost\)\.\nDid not finish: terminal \(1\)\nTop spend: terminal \$1\.50 \(2 runs\)$/u,
    );
  });

  it("sends when two hours late and skips the day when seven hours late", async () => {
    const { sent, notifier, turnOn, at } = await setup();
    await turnOn();
    at(new Date(DUE.getTime() + 2 * HOUR));
    await notifier().runOnce();
    assert.equal(sent.length, 1);

    at(new Date(DUE.getTime() + 31 * HOUR));
    await notifier().runOnce();
    assert.equal(sent.length, 1);
    at(new Date(DUE.getTime() + 48 * HOUR));
    await notifier().runOnce();
    assert.equal(sent.length, 2);
  });

  it("stops when turned off, and needs a destination", async () => {
    const { database, sent, notifier, turnOn } = await setup();
    assert.equal(await database.alerts.saveSummarySettings(ORGANIZATION, EIGHT, DUE), false);
    await turnOn();
    await database.alerts.saveSummarySettings(ORGANIZATION, { ...EIGHT, enabled: false }, DUE);
    await notifier().runOnce();
    assert.equal(sent.length, 0);
  });
});
