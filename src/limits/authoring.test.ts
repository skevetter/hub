import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { describeTriggerYaml } from "../triggers/configuration/describe.js";
import { projectTriggerForm, patchTriggerYaml } from "../triggers/configuration/editor.js";
import { compileTriggerDocument } from "../triggers/configuration/index.js";

const MANUAL = "  manual.run:\n    filters:\n      from_users: [alice]";

function document(limits: string, on = MANUAL): string {
  return `name: deploy
on:
${on}
${limits}run:
  target:
    daemon: devbox
    cwd: /workspace/webapp
  script: make deploy
`;
}

describe("limits in a trigger document", () => {
  it("compiles them for every event, under the trigger's own name", () => {
    const { events } = compileTriggerDocument(
      document(
        "limits:\n  daily_runs: 3\n",
        '  manual.run:\n    filters:\n      from_users: [alice]\n  schedule.tick:\n    recurrence:\n      timezone: UTC\n      start: "2026-01-01T09:00:00"\n      rule: FREQ=DAILY',
      ),
    );
    assert.deepEqual(
      events.map(({ limits }) => limits),
      events.map(() => ({ scope: "deploy", runNames: ["deploy", "deploy-event-2"], dailyRuns: 3 })),
    );
  });

  it("leaves a trigger without limits alone", () => {
    assert.equal(compileTriggerDocument(document("")).events[0]?.limits, undefined);
  });

  it.each([
    "daily_cost_usd: 0.05",
    "daily_cost_usd: 1001",
    "daily_runs: 0",
    "daily_runs: 1.5",
    "run_cost_usd: 0",
    "consecutive_failures: 1",
    "consecutive_failures: 21",
    "weekly_runs: 1",
  ])("refuses %s", (limit) => {
    assert.throws(() => compileTriggerDocument(document(`limits:\n  ${limit}\n`)));
  });

  it("refuses a limits key with no limit in it", () => {
    assert.throws(() => compileTriggerDocument(document("limits: {}\n")));
  });

  it("says what they do", () => {
    const summary = describeTriggerYaml(
      document("limits:\n  daily_cost_usd: 10\n  daily_runs: 50\n  consecutive_failures: 3\n"),
    );
    assert.match(
      summary ?? "",
      / It stops after \$10 or 50 runs in 24 hours; pauses after 3 failures in a row\.$/u,
    );
  });

  it("is read and written by the form, keeping comments", () => {
    const yaml = document("limits:\n  daily_runs: 3 # enough\n");
    const projection = projectTriggerForm(yaml);
    assert.ok(projection.status === "editable");
    assert.equal(projection.value.limits?.daily_runs, "3");

    assert.ok(projection.value.limits);
    const limits = { ...projection.value.limits, run_cost_usd: "2.5" };
    const written = patchTriggerYaml(yaml, { ...projection.value, limits });
    assert.match(written, /daily_runs: 3 # enough\n {2}run_cost_usd: 2\.5\n/u);

    const cleared = patchTriggerYaml(written, {
      ...projection.value,
      limits: { ...limits, daily_runs: "", run_cost_usd: "" },
    });
    assert.doesNotMatch(cleared, /limits/u);
  });
});
