import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { causeLine, explainFailure, type ExplainedTrigger } from "./explain.js";

const step = {
  id: "fix",
  maxRuntimeMs: 1_800_000,
  idleTimeoutMs: 600_000,
  agent: { provider: "claude/sonnet" },
};
const trigger = {
  maxRuntimeMs: 3_600_000,
  limits: { runCostUsd: 2 },
  steps: [step],
} satisfies ExplainedTrigger;
const context = { trigger, step, stepId: "fix" };

describe("explainFailure", () => {
  it("says which limit a run reached and its value", () => {
    assert.equal(
      explainFailure("step_idle_timeout", context)?.message,
      "The agent on step “fix” was quiet for longer than its idle limit of 10m.",
    );
    assert.equal(
      explainFailure("step_hard_timeout", context)?.message,
      "Step “fix” reached its time limit of 30m.",
    );
    assert.equal(
      explainFailure("whole_run_timeout", context)?.message,
      "The run reached its time limit of 1h.",
    );
    assert.equal(
      explainFailure("run_cost_limit", context)?.message,
      "The run reached its cost limit of $2.00.",
    );
  });

  it("says to reconnect a daemon which was offline until the deadline", () => {
    assert.deepEqual(explainFailure("daemon vps was offline until the deadline", context), {
      message: "Daemon vps was offline until the deadline.",
      next: "Reconnect the daemon, then Run again.",
    });
  });

  it("still reads when the trigger cannot be found", () => {
    assert.equal(
      explainFailure("step_hard_timeout", {})?.message,
      "The step reached its time limit.",
    );
  });

  it("says how to allow what the agent asked for", () => {
    assert.match(
      explainFailure("permission required: Bash", context)?.next ?? "",
      /Limit to the checkout under Execution mode on step “fix”/u,
    );
    assert.match(
      explainFailure("permission required: Bash(git config:*)", context)?.next ?? "",
      /add Bash\(git config:\*\) to allowedTools/u,
    );
  });

  it("names who rejected an approval and how many passes ran", () => {
    const output = { decision: "rejected", decided_by: "Ada", decisionId: "1" };
    assert.equal(
      explainFailure("approval_rejected", { ...context, output })?.message,
      "Ada rejected the approval on step “fix”.",
    );
    assert.equal(
      explainFailure("repeat_exhausted", { passes: 3 })?.message,
      "Still failing after 3 passes.",
    );
  });

  it("says what to do about an answer from a service, by its status", () => {
    assert.match(explainFailure("request returned HTTP 404", context)?.next ?? "", /URL/u);
    assert.match(explainFailure("request returned HTTP 503", context)?.next ?? "", /recover/u);
  });

  it("names the connection the CI checks could not be read through", () => {
    const failure = explainFailure(
      "github_checks_unavailable: connection capability is unavailable: acme-github",
      context,
    );
    assert.match(failure?.next ?? "", /“acme-github” under Connections/u);
  });

  it("says when it does not know the cause", () => {
    assert.match(explainFailure("internal", context)?.message ?? "", /does not record/u);
    assert.match(
      explainFailure("terminal ended before reporting an exit code", context)?.message ?? "",
      /cause was not recorded/u,
    );
  });

  it("advises on a rejected push only as far as git said why", () => {
    const tail = " ! [rejected] a -> a (fetch first)\nerror: failed to push some refs to 'x'";
    const behind = { ...context, output: { exit_code: 1, output_tail: tail, truncated: false } };
    assert.match(explainFailure("script exited 1", behind)?.next ?? "", /commits this one lacks/u);
  });

  it("leaves a reason with no words of its own alone", () => {
    assert.equal(explainFailure("canceled", context), undefined);
    assert.equal(explainFailure("script exited 1", context), undefined);
  });
});

describe("causeLine", () => {
  it("picks git's cause over the hint under it", () => {
    const push = [
      "To github.com:acme/app.git",
      " ! [rejected]        main -> main (fetch first)",
      "error: failed to push some refs",
      "hint: 'git pull' before pushing again.",
    ].join("\n");
    assert.equal(causeLine(push), "error: failed to push some refs");
  });

  it("keeps a template's waiting line with the addresses under it", () => {
    const tail = "waiting: an update is open. Merge it:\nhttps://github.com/acme/app/pull/7\n";
    assert.equal(
      causeLine(tail),
      "an update is open. Merge it: https://github.com/acme/app/pull/7",
    );
    assert.equal(causeLine("see\nhttps://example.test/a"), "see https://example.test/a");
  });

  it("keeps a template's own refusal, and otherwise the last line", () => {
    assert.equal(
      causeLine("error: earlier\nrefused: CI is still failing\n"),
      "CI is still failing",
    );
    assert.equal(causeLine("fetching\ntests failed\n\n"), "tests failed");
    assert.equal(causeLine(""), undefined);
  });
});
