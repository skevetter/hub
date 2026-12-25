import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { memberStepOutput } from "../run-timeline/member-redaction.js";
import { createDurableWorkflowHandler, type DurableWorkflowEngine } from "./engine.js";
import type { OutboundRequest, OutboundResponse, SendRequest } from "./http-request.js";
import type { RequestCredentials, RequestTarget } from "./request-credentials.js";
import { ConnectionNotReadyError } from "../providers/request-credentials.js";
import { fixture, run, stepsDocument, stepsOf, type Fixture } from "./test-utils/wait-fixture.js";
import { listRunsAwaitingApproval } from "./wait-queries.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const SHA = "a".repeat(40);
const TOKEN = "installation-token-secret";

function document(wait = `repo: acme/app\n        ref: ${SHA}`, extra = "") {
  return stepsDocument(`  - id: ci
    wait:
      github_checks:
        connection: github
        ${wait}
${extra}  - id: report
    request:
      method: POST
      url: https://service.example/report
      body:
        conclusion: \${{ steps.ci.outputs.conclusion }}
        failed: \${{ steps.ci.outputs.failed }}
`);
}

interface ListedRun {
  id?: number;
  workflow_id?: number;
  name: string;
  event?: string;
  status?: string;
  conclusion?: string | null;
  run_attempt?: number;
  created_at?: string;
}

function listed(runs: readonly ListedRun[], total = runs.length): OutboundResponse {
  const workflowRuns = runs.map((entry, index) => ({
    id: index + 1,
    workflow_id: index + 1,
    event: "push",
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    created_at: "2026-01-01T00:00:00Z",
    html_url: `https://github.com/acme/app/actions/runs/${String(index + 1)}`,
    ...entry,
  }));
  return answer(200, JSON.stringify({ total_count: total, workflow_runs: workflowRuns }));
}

function answer(status: number, body = "{}"): OutboundResponse {
  return { status, contentType: "application/json", body, truncated: false };
}

async function harness(yaml: string) {
  const context = await fixture(yaml);
  const clock = { at: Date.now() };
  const reads: OutboundRequest[] = [];
  const reports: OutboundRequest[] = [];
  const targets: RequestTarget[] = [];
  const revoked = { count: 0 };
  const provider = { ready: true };
  const github: { answer: (request: OutboundRequest) => OutboundResponse } = {
    answer: () => listed([]),
  };
  const send: SendRequest = async (request) => {
    if (request.url.host !== "api.github.com") {
      reports.push(request);
      return answer(200);
    }
    reads.push(request);
    return github.answer(request);
  };
  const credentials: RequestCredentials = {
    key: () => Promise.reject(new Error("no stored key is used")),
    token: async (_project, slug, _value, target) => {
      if (slug !== "github") throw new Error(`connection slug is unavailable: ${slug}`);
      if (!provider.ready) throw new ConnectionNotReadyError(slug);
      targets.push(target);
      return {
        token: TOKEN,
        release: async () => {
          revoked.count += 1;
        },
      };
    },
  };
  const start = () =>
    createDurableWorkflowHandler({
      retry: { sleep: async () => undefined, random: () => 0 },
      database: context.database,
      entitlements: context.entitlements,
      providers: [context.provider],
      sendRequest: send,
      requestCredentials: credentials,
      now: () => new Date(clock.at),
    });
  const first = start();
  await first.handler(context.trigger);
  await drain(first.engine);
  return {
    context,
    clock,
    reads,
    reports,
    targets,
    revoked,
    github,
    provider,
    start,
    engine: first.engine,
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;

async function drain(engine: DurableWorkflowEngine) {
  for (let cycle = 0; cycle < 8; cycle += 1) {
    await engine.processAvailable();
    await engine.waitReadsSettled();
  }
}

async function later(held: Harness, milliseconds: number, engine = held.engine) {
  held.clock.at += milliseconds;
  await drain(engine);
}

async function ciStep(context: Fixture) {
  const [step] = await stepsOf(context);
  assert.ok(step);
  return step;
}

function reported(held: Harness): unknown {
  return JSON.parse(held.reports[0]?.body ?? "null");
}

describe("a wait for CI", () => {
  it("shows running workflows, then finishes with the result", async () => {
    const held = await harness(document());
    assert.equal(held.reads.length, 0);
    held.github.answer = () =>
      listed([{ name: "CI", status: "in_progress", conclusion: null }, { name: "Lint" }]);
    await later(held, 10 * SECOND);

    const waiting = (await ciStep(held.context)).output;
    assert.deepEqual(waiting, {
      wait: "github_checks",
      repo: "acme/app",
      ref: SHA,
      sha: SHA,
      startedAt: new Date(held.clock.at - 10 * SECOND).toISOString(),
      runs: [
        {
          name: "CI",
          conclusion: null,
          url: "https://github.com/acme/app/actions/runs/1",
        },
        {
          name: "Lint",
          conclusion: "success",
          url: "https://github.com/acme/app/actions/runs/2",
        },
      ],
    });
    assert.deepEqual(memberStepOutput(waiting), waiting);
    assert.equal(held.reports.length, 0);

    held.github.answer = () => listed([{ name: "CI" }, { name: "Lint" }]);
    await later(held, 30 * SECOND);

    assert.equal((await run(held.context)).status, "succeeded");
    assert.deepEqual(reported(held), { conclusion: "success", failed: "" });
    const output = (await ciStep(held.context)).output;
    assert.deepEqual(memberStepOutput(output), output);
  });

  it.each([
    {
      name: "a failure among passes",
      runs: [
        { name: "CI", conclusion: "failure" },
        { name: "Lint", conclusion: "cancelled" },
        { name: "Docs" },
      ],
      expected: { conclusion: "failure", failed: "CI, Lint" },
    },
    {
      name: "only skipped and neutral runs",
      runs: [
        { name: "CI", conclusion: "skipped" },
        { name: "Lint", conclusion: "neutral" },
      ],
      expected: { conclusion: "success", failed: "" },
    },
    {
      name: "a newer run of one workflow",
      runs: [
        { name: "CI", workflow_id: 7, conclusion: "failure" },
        { name: "CI", workflow_id: 7, created_at: "2026-01-02T00:00:00Z" },
      ],
      expected: { conclusion: "success", failed: "" },
    },
    {
      name: "a later attempt",
      runs: [
        { name: "CI", workflow_id: 7, run_attempt: 2 },
        {
          name: "CI",
          workflow_id: 7,
          conclusion: "failure",
          created_at: "2026-01-02T00:00:00Z",
        },
      ],
      expected: { conclusion: "success", failed: "" },
    },
    {
      name: "one workflow run by two events",
      runs: [
        { name: "CI", workflow_id: 7, conclusion: "failure" },
        {
          name: "CI",
          workflow_id: 7,
          event: "pull_request",
          created_at: "2026-01-02T00:00:00Z",
        },
      ],
      expected: { conclusion: "failure", failed: "CI" },
    },
  ])("concludes from $name", async ({ runs, expected }) => {
    const held = await harness(document());
    held.github.answer = () => listed(runs);
    await later(held, 10 * SECOND);

    assert.deepEqual(reported(held), expected);
    assert.equal((await ciStep(held.context)).status, "succeeded");
  });

  it("counts only the named workflows", async () => {
    const held = await harness(
      document(`repo: acme/app\n        ref: ${SHA}\n        workflows: [CI]`),
    );
    held.github.answer = () => listed([{ name: "CI" }, { name: "Nightly", conclusion: "failure" }]);
    await later(held, 10 * SECOND);

    assert.deepEqual(reported(held), { conclusion: "success", failed: "" });
  });

  it("ends with none after five minutes without a workflow run", async () => {
    const held = await harness(document());
    await later(held, 4 * MINUTE);
    assert.equal((await ciStep(held.context)).status, "running");

    await later(held, MINUTE);

    assert.deepEqual(reported(held), { conclusion: "none", failed: "" });
  });

  it("resolves a branch once and keeps checking that commit", async () => {
    const held = await harness(document("repo: acme/app\n        ref: feature/new-thing"));
    held.github.answer = (request) =>
      request.url.pathname.includes("/commits/")
        ? { ...answer(200, SHA), contentType: "application/vnd.github.sha" }
        : listed([{ name: "CI", status: "queued", conclusion: null }]);
    await later(held, 10 * SECOND);
    await later(held, 30 * SECOND);

    assert.deepEqual(
      held.reads.map(({ url }) => `${url.pathname}${url.search}`),
      [
        "/repos/acme/app/commits/feature/new-thing",
        `/repos/acme/app/actions/runs?head_sha=${SHA}&per_page=100&exclude_pull_requests=true`,
        `/repos/acme/app/actions/runs?head_sha=${SHA}&per_page=100&exclude_pull_requests=true`,
      ],
    );
  });

  it("sends the token only to api.github.com, revokes it and never stores it", async () => {
    const held = await harness(document());
    held.github.answer = () => listed([{ name: "CI" }]);
    await later(held, 10 * SECOND);

    assert.deepEqual(
      held.targets.map(({ url }) => url.host),
      ["api.github.com"],
    );
    assert.equal(held.revoked.count, 1);
    assert.equal(held.reads[0]?.headers["authorization"], `Bearer ${TOKEN}`);
    const stored = await testDatabaseRuntime(held.context.database).query(
      `select (select json_agg(step) from workflow_step_runs step)::text as steps`,
      [],
    );
    assert.equal(JSON.stringify(stored.rows).includes(TOKEN), false);
  });

  it.each([401, 403, 404, 422])("fails when GitHub answers %i", async (status) => {
    const held = await harness(document());
    held.github.answer = () => answer(status);
    await later(held, 10 * SECOND);

    const step = await ciStep(held.context);
    assert.equal(step.status, "failed");
    assert.match(step.failureReason ?? "", /^github_checks_unavailable: GitHub answered/);
    assert.match(step.failureReason ?? "", /Actions: Read-only/);
    assert.equal((await run(held.context)).status, "failed");
  });

  it("fails when the commit has more runs than one page holds", async () => {
    const held = await harness(document());
    held.github.answer = () => listed([{ name: "CI" }], 101);
    await later(held, 10 * SECOND);

    assert.equal((await ciStep(held.context)).status, "failed");
  });

  it("reads again while the connection's provider is not set up", async () => {
    const held = await harness(document());
    held.github.answer = () => listed([{ name: "CI" }]);
    held.provider.ready = false;
    await later(held, 10 * SECOND);
    assert.equal((await ciStep(held.context)).status, "running");

    held.provider.ready = true;
    await later(held, 60 * SECOND);
    assert.equal((await ciStep(held.context)).status, "succeeded");
  });

  it("gives up on a provider which stays unset", async () => {
    const held = await harness(document());
    held.provider.ready = false;
    for (let read = 0; read < 12; read += 1) await later(held, 5 * 60 * SECOND);

    assert.equal(
      (await ciStep(held.context)).failureReason,
      "github_checks_unavailable: connection capability is unavailable: github",
    );
  });

  it("fails on a connection that does not exist", async () => {
    const held = await harness(document().replace("connection: github", "connection: elsewhere"));
    await later(held, 10 * SECOND);

    assert.equal(
      (await ciStep(held.context)).failureReason,
      "github_checks_unavailable: connection slug is unavailable: elsewhere",
    );
  });

  it.each([
    { name: "a server error", response: () => answer(500) },
    {
      name: "a rate limit",
      response: () => answer(403, '{"message":"API rate limit exceeded"}'),
    },
    {
      name: "a timeout",
      response: (): OutboundResponse => {
        throw new Error("The operation was aborted due to timeout");
      },
    },
  ])("keeps waiting, less often, through $name", async ({ response }) => {
    const held = await harness(document());
    held.github.answer = response;
    await later(held, 10 * SECOND);
    await later(held, 30 * SECOND);
    assert.equal(held.reads.length, 2);
    await later(held, 30 * SECOND);
    assert.equal(held.reads.length, 2);
    await later(held, 30 * SECOND);
    assert.equal(held.reads.length, 3);
    assert.equal((await ciStep(held.context)).status, "running");

    held.github.answer = () => listed([{ name: "CI" }]);
    await later(held, 5 * MINUTE);
    assert.equal((await run(held.context)).status, "succeeded");
  });

  it("times out at its limit", async () => {
    const held = await harness(document(undefined, "    max_runtime: 1m\n"));
    held.github.answer = () => listed([{ name: "CI", status: "in_progress", conclusion: null }]);
    await later(held, 10 * SECOND);
    await later(held, MINUTE);

    assert.equal((await ciStep(held.context)).failureReason, "step_hard_timeout");
    assert.equal(held.reports.length, 0);
  });

  it("carries on after a restart", async () => {
    const held = await harness(document());
    held.github.answer = () => listed([{ name: "CI", status: "queued", conclusion: null }]);
    await later(held, 10 * SECOND);
    await held.engine.stop();
    const second = held.start();
    held.github.answer = () => listed([{ name: "CI" }]);
    await later(held, 30 * SECOND, second.engine);

    assert.equal((await run(held.context)).status, "succeeded");
  });

  it("is not an approval: it is not listed and cannot be answered", async () => {
    const held = await harness(document());

    assert.deepEqual(
      await listRunsAwaitingApproval(testDatabaseRuntime(held.context.database), "org-1"),
      [],
    );
    assert.deepEqual(
      await held.engine.decideWaitStep({
        organizationId: "org-1",
        runId: (await run(held.context)).id,
        stepId: "ci",
        decision: "approved",
        decidedBy: "alice",
        mayDecide: () => true,
      }),
      { status: "step_not_waiting" },
    );
  });

  it("refuses a ref that would change which endpoint is read", async () => {
    const held = await harness(
      document("repo: acme/app\n        ref: ${{ paseo.prompt }}/../../issues"),
    );

    assert.equal((await run(held.context)).status, "failed");
    assert.equal(held.reads.length, 0);
  });
});
