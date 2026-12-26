import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { compileTriggerDocument } from "../triggers/configuration/index.js";
import { createDurableWorkflowHandler, type DurableWorkflowEngine } from "./engine.js";
import type { OutboundRequest, SendRequest } from "./http-request.js";
import { activityRunDetailView } from "../projects/activity-run-view.js";
import { createRunReads } from "../public-operations/runs.js";
import type { PublicAuthorization } from "../public-operations/types.js";
import { describePasses } from "../triggers/run-passes.js";
import { fixture, run, stepsDocument, stepsOf } from "./test-utils/wait-fixture.js";

const HOUR = 3_600_000;

/** `check` asks the service how CI went; `fix` runs while it says red and ends each pass. */
function loop(options: { max?: number; onExhausted?: "fail" | "continue" } = {}) {
  const { max = 3, onExhausted = "fail" } = options;
  return stepsDocument(`  - id: check
    request:
      method: POST
      url: https://service.example/check
      body:
        fixed: \${{ previous('fix').outputs.body }}
  - id: fix
    if: \${{ steps.check.outputs.body == 'red' }}
    request:
      method: POST
      url: https://service.example/fix
    repeat:
      from: check
      while: \${{ steps.check.outputs.body == 'red' }}
      max: ${String(max)}
      on_exhausted: ${onExhausted}
  - id: report
    request:
      method: POST
      url: https://service.example/report
      body:
        last: \${{ steps.check.outputs.body }}
`);
}

/** Answers each check from `checks`, then keeps giving the last answer. */
async function harness(document: string, checks: readonly string[]) {
  const context = await fixture(document);
  const clock = { at: Date.now() };
  const sent: OutboundRequest[] = [];
  let asked = 0;
  const send: SendRequest = async (request) => {
    sent.push(request);
    const path = request.url.pathname;
    let body = `${path.slice(1)}-${String(sent.length)}`;
    if (path === "/check") body = checks[Math.min(asked++, checks.length - 1)] ?? "green";
    return { status: 200, contentType: "text/plain", body, truncated: false };
  };
  const start = () =>
    createDurableWorkflowHandler({
      retry: { sleep: async () => undefined, random: () => 0 },
      database: context.database,
      entitlements: context.entitlements,
      providers: [context.provider],
      sendRequest: send,
      now: () => new Date(clock.at),
    });
  const first = start();
  await first.handler(context.trigger);
  await drain(first.engine);
  return { context, clock, sent, start, engine: first.engine };
}

async function drain(engine: DurableWorkflowEngine) {
  for (let cycle = 0; cycle < 24; cycle += 1) await engine.processAvailable();
}

type Harness = Awaited<ReturnType<typeof harness>>;

const paths = (held: Harness) => held.sent.map(({ url }) => url.pathname.slice(1));
const bodies = (held: Harness, path: string) =>
  held.sent
    .filter(({ url }) => url.pathname === path)
    .map(({ body }) => JSON.parse(String(body)) as unknown);

async function history(held: Harness) {
  const rows = await held.context.database.repeats.history((await run(held.context)).id);
  return rows.map((row) => `${row.stepId} ${String(row.iteration)} ${row.status}`);
}

async function ended(held: Harness) {
  const current = await run(held.context);
  return [current.status, current.outcome === "accepted" ? current.failureReason : null];
}

describe("repeat in the durable workflow engine", () => {
  it("runs the range again until while is false", async () => {
    const held = await harness(loop(), ["red", "green"]);

    assert.deepEqual(paths(held), ["check", "fix", "check", "report"]);
    assert.deepEqual(await ended(held), ["succeeded", null]);
    assert.deepEqual(await history(held), [
      "check 1 succeeded",
      "fix 1 succeeded",
      "report 1 succeeded",
      "check 2 succeeded",
      "fix 2 skipped",
    ]);
    const current = await stepsOf(held.context);
    assert.deepEqual(
      current.map((step) => step.iteration),
      [2, 2, 1],
    );
  });

  it("reads the pass before through previous(), null on the first", async () => {
    const held = await harness(loop(), ["red", "green"]);

    assert.deepEqual(bodies(held, "/check"), [{ fixed: null }, { fixed: "fix-2" }]);
    assert.deepEqual(bodies(held, "/report"), [{ last: "green" }]);
  });

  it("fails the run when the last pass still wants another", async () => {
    const held = await harness(loop(), ["red"]);

    assert.deepEqual(await ended(held), ["failed", "repeat_exhausted"]);
    assert.deepEqual(paths(held), ["check", "fix", "check", "fix", "check", "fix"]);
  });

  it("carries on after the last pass with on_exhausted: continue", async () => {
    const held = await harness(loop({ max: 2, onExhausted: "continue" }), ["red"]);

    assert.deepEqual(await ended(held), ["succeeded", null]);
    assert.deepEqual(paths(held), ["check", "fix", "check", "fix", "report"]);
  });

  it("reports the current pass, and the earlier ones when asked for history", async () => {
    const held = await harness(loop({ max: 2 }), ["red"]);
    const { id, organizationId } = await run(held.context);
    const reads = createRunReads(held.context.database);
    const access: PublicAuthorization = {
      organizationId,
      credentialId: "credential",
      scopes: ["runs:read"],
      kind: "apiKey",
    };

    const current = await reads.read(access, id);
    const everything = await reads.read(access, id, { history: true });

    assert.ok(current.status === "found" && everything.status === "found");
    const listed = (read: typeof current) =>
      read.run.steps.map((step) => `${step.id} ${String(step.iteration)}`);
    assert.deepEqual(listed(current), ["check 2", "fix 2", "report 1"]);
    assert.deepEqual(listed(everything), ["check 1", "fix 1", "check 2", "fix 2", "report 1"]);

    const activity = await held.context.database.findOrganizationActivityRun(organizationId, id);
    assert.ok(activity);
    const detail = activityRunDetailView(activity, []);
    const passes = await describePasses(held.context.database, activity, detail, {
      forMember: false,
    });
    assert.deepEqual(passes.repeats, [{ from: 0, to: 1, max: 2 }]);
    assert.equal(detail.run.failure?.message, "Still failing after 2 passes.");
    assert.equal(detail.earlierSteps?.length, 2);
  });

  it("repeats a single step when from is itself", async () => {
    const document = stepsDocument(`  - id: check
    request:
      method: POST
      url: https://service.example/check
    repeat:
      from: check
      while: \${{ steps.check.outputs.body == 'red' }}
      max: 5
`);
    const held = await harness(document, ["red", "red", "green"]);

    assert.deepEqual(paths(held), ["check", "check", "check"]);
    assert.deepEqual(await ended(held), ["succeeded", null]);
  });

  it("asks an approval in the range again on each pass", async () => {
    const document = stepsDocument(`  - id: approve
    wait:
      approval:
        message: "Again?"
  - id: check
    request:
      method: POST
      url: https://service.example/check
    repeat:
      from: approve
      while: \${{ steps.check.outputs.body == 'red' }}
      max: 3
`);
    const held = await harness(document, ["red", "green"]);
    const approve = async () => {
      await held.engine.decideWaitStep({
        organizationId: "org-1",
        runId: (await run(held.context)).id,
        stepId: "approve",
        decision: "approved",
        decidedBy: "alice",
        mayDecide: () => true,
      });
      await drain(held.engine);
    };
    await approve();
    assert.equal((await run(held.context)).status, "running");
    await approve();

    assert.deepEqual(await ended(held), ["succeeded", null]);
    assert.deepEqual(paths(held), ["check", "check"]);
  });

  it("adds a pass once, however often it is asked", async () => {
    const document = stepsDocument(`  - id: check
    request:
      method: POST
      url: https://service.example/check
  - id: hold
    wait:
      delay: 1h
`);
    const held = await harness(document, ["red"]);
    const { id } = await run(held.context);
    const attempts = await Promise.all(
      Array.from({ length: 20 }, () =>
        held.context.database.repeats.startPass({
          triggerRunId: id,
          fromOrdinal: 0,
          toOrdinal: 0,
          iteration: 1,
        }),
      ),
    );

    assert.equal(attempts.filter(Boolean).length, 1);
  });

  it("keeps its passes across a restart and ends at the run deadline", async () => {
    const document = stepsDocument(`  - id: pause
    wait:
      delay: 1h
    repeat:
      from: pause
      while: \${{ true }}
      max: 3
`);
    const held = await harness(document, []);
    const second = held.start();
    held.clock.at += HOUR + 1_000;
    await drain(second.engine);

    assert.deepEqual(await history(held), ["pause 1 succeeded", "pause 2 running"]);
    held.clock.at += 24 * HOUR;
    await drain(second.engine);
    assert.equal((await run(held.context)).status, "timed_out");
  });
});

describe("repeat in a trigger document", () => {
  const request = (id: string, extra = "") => `  - id: ${id}
    request:
      method: POST
      url: https://service.example/${id}
${extra}`;
  const repeat = (from: string, max = 3, condition = "true") => `    repeat:
      from: ${from}
      while: \${{ ${condition} }}
      max: ${String(max)}
`;
  const refuses = (steps: string, message: RegExp) =>
    assert.throws(() => compileTriggerDocument(stepsDocument(steps)), message);

  it("refuses a range which starts after its step, or overlaps another", () => {
    refuses(request("a", repeat("b")) + request("b"), /repeat.from must name/u);
    refuses(request("a", repeat("nope")), /repeat.from must name/u);
    refuses(
      request("a") + request("b", repeat("a")) + request("c", repeat("b")),
      /cannot overlap/u,
    );
  });

  it("refuses passes outside 2 to 10, and more than 60 step runs", () => {
    refuses(request("a", repeat("a", 1)), /max/u);
    refuses(request("a", repeat("a", 11)), /max/u);
    const many = Array.from({ length: 6 }, (_, index) => request(`s${String(index)}`)).join("");
    refuses(many + request("z", repeat("s0", 10)), /at most 60/u);
  });

  it("allows previous() only between steps of one range", () => {
    const reads = request("b", "      body: \"${{ previous('a').outputs.body }}\"\n");
    refuses(request("a") + reads, /inside one repeat range/u);
    refuses(
      request("a", repeat("a", 2, "previous('b').outputs.body == 'x'")) + request("b"),
      /inside one repeat range/u,
    );
  });

  it("counts every pass in the run deadline", () => {
    const [once] = compileTriggerDocument(stepsDocument(request("a") + request("b"))).events;
    const [thrice] = compileTriggerDocument(
      stepsDocument(request("a") + request("b", repeat("a"))),
    ).events;
    assert.ok(once !== undefined && thrice !== undefined);
    assert.equal(thrice.maxRuntimeMs, once.maxRuntimeMs * 3);
  });
});
