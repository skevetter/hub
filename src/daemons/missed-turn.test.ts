import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { RunTimelineBus } from "../run-timeline/bus.js";
import { RunTimeline } from "../run-timeline/index.js";
import { createTimelineScrubber } from "../run-timeline/scrub.js";
import type { AgentTimelinePage } from "./agents/index.js";
import { readMissedTurn } from "./missed-turn.js";
import { turnEndFixture, type TurnEndFixtureOptions } from "./test-utils/turn-end-fixture.js";
import { TURN_END_COMPLETION, TURN_END_SETTLE_MS } from "./turn-end.js";

type Entry = AgentTimelinePage["entries"][number];
type Item = Entry["item"];

const PROMPT_ID = "execution-1";
const SETTLED = TURN_END_SETTLE_MS + 1;
const METRICS = [{ label: "Model", value: "test" }];

/** The row the daemon stamps when a turn completes normally. */
class Footer {
  constructor(readonly item: Item) {}
}
const footer = (item: Item) => new Footer(item);

const said = (text: string, messageId = "message-1"): Item => ({
  type: "assistant_message",
  text,
  messageId,
});
const tool: Item = {
  type: "tool_call",
  callId: "call-1",
  name: "shell",
  status: "completed",
  error: null,
  detail: { type: "unknown", input: null, output: null },
};

function entry(item: Item | Footer, seq: number): Entry {
  const row: Entry = {
    item: item instanceof Footer ? item.item : item,
    timestamp: "2026-01-01T00:00:00.000Z",
    seqStart: seq,
    seqEnd: seq,
  };
  if (item instanceof Footer) row.turnMetrics = METRICS;
  return row;
}

/** A timeline page holding one prompt and what followed it; `footer` marks a completed turn. */
function page(promptId: string, items: ReadonlyArray<Item | Footer>): AgentTimelinePage {
  const prompt: Item = { type: "user_message", text: "Do the work", clientMessageId: promptId };
  const entries = [prompt, ...items].map((item, index) => entry(item, index));
  return {
    epoch: "epoch-1",
    reset: false,
    staleCursor: false,
    gap: false,
    startCursor: { epoch: "epoch-1", seq: 0 },
    endCursor: { epoch: "epoch-1", seq: entries.length - 1 },
    hasOlder: false,
    hasNewer: false,
    entries,
  };
}

describe("reading a missed turn from the timeline", () => {
  const read = (items: Parameters<typeof page>[1]) =>
    readMissedTurn(page(PROMPT_ID, items), PROMPT_ID);

  it("accepts a turn the daemon stamped as completed", () => {
    const missed = read([tool, footer(said("All done.")), { type: "reasoning", text: "x" }]);
    assert.equal(missed?.completed, true);
    assert.equal(missed.closing?.text, "All done.");
    assert.equal(missed.sequence, 3);
  });

  const unfinished: ReadonlyArray<[string, Parameters<typeof read>[0]]> = [
    ["a turn with no completion stamp", [tool, said("Partly")]],
    ["work after the last completed turn", [footer(said("Done.")), tool]],
    ["a failure after it", [footer(said("Done.")), { type: "error", message: "boom" }]],
    [
      "a second prompt that was canceled",
      [footer(said("Done.")), { type: "user_message", text: "again" }],
    ],
  ];

  it.each(unfinished)("refuses %s", (_name, items) => {
    assert.equal(read(items)?.completed, false);
  });

  it("answers nothing when the page does not reach the prompt", () => {
    assert.equal(readMissedTurn(page("another", []), PROMPT_ID), undefined);
  });

  it("takes only the last message after the last piece of work as closing text", () => {
    const missed = read([said("Looking."), tool, said("First.", "a"), said("Last.", "b")]);
    assert.equal(missed?.closing?.text, "Last.");
  });
});

describe("a turn that ended while Hub was down", () => {
  async function restarted(
    options: Partial<TurnEndFixtureOptions>,
    arrange: (fixture: Awaited<ReturnType<typeof turnEndFixture>>, executionId: string) => void,
  ) {
    const organizationId = "org-missed-turn";
    const database = await createTestDatabase({ organizationIds: [organizationId] });
    const fixture = await turnEndFixture({
      database,
      organizationId,
      completeOnTurnEnd: true,
      ...options,
    });
    const { execution, step } = await fixture.dispatch();
    arrange(fixture, execution.id);
    await fixture.restart();
    return {
      fixture,
      step,
      execution: () => fixture.execution(execution.id),
      async close() {
        await fixture.lifecycle.stop();
        await database.close();
      },
    };
  }

  const finished = (executionId: string) => page(executionId, [tool, footer(said("All done."))]);

  it("completes the step with the closing text after the settle period", async () => {
    const run = await restarted({ workflow: true }, (fixture, executionId) => {
      fixture.state.timeline = finished(executionId);
    });
    try {
      assert.equal((await run.execution()).status, "running");
      await run.fixture.clock.advance(SETTLED);
      const execution = await run.execution();
      assert.equal(execution.status, "succeeded");
      assert.ok(run.step);
      const step = await run.fixture.database.findWorkflowStepRunById(run.step.id);
      assert.deepEqual(step?.output, {
        status: "succeeded",
        completion: TURN_END_COMPLETION,
        output: "All done.",
      });
    } finally {
      await run.close();
    }
  });

  it("sends the reply the agent gave before the restart", async () => {
    const onRunReplyAnswer = vi.fn();
    const run = await restarted({ onRunReplyAnswer }, (fixture, executionId) => {
      fixture.state.timeline = finished(executionId);
    });
    try {
      await run.fixture.clock.advance(SETTLED);
      assert.equal((await run.execution()).status, "succeeded");
      assert.deepEqual(onRunReplyAnswer.mock.calls[0]?.[2], {
        text: "All done.",
        truncated: false,
      });
    } finally {
      await run.close();
    }
  });

  type Arrange = Parameters<typeof restarted>[1];
  const unsure: ReadonlyArray<[string, Arrange]> = [
    [
      "the turn has no completion stamp",
      (fixture, id) => {
        fixture.state.timeline = page(id, [said("Stopped here")]);
      },
    ],
    [
      "a permission is pending",
      (fixture, id) => {
        fixture.state.timeline = finished(id);
        fixture.state.pendingPermissions = [{ id: "permission-1" }];
      },
    ],
    [
      "the agent is still working",
      (fixture, id) => {
        fixture.state.timeline = finished(id);
        fixture.state.status = "running";
      },
    ],
    ["the timeline cannot be read", () => {}],
  ];

  it.each(unsure)("leaves the execution running when %s", async (_name, arrange) => {
    const run = await restarted({}, arrange);
    try {
      await run.fixture.clock.advance(SETTLED);
      assert.equal((await run.execution()).status, "running");
    } finally {
      await run.close();
    }
  });

  it("lets a new turn during the settle period win", async () => {
    const run = await restarted({}, (fixture, executionId) => {
      fixture.state.timeline = finished(executionId);
    });
    try {
      await run.fixture.deliver(run.fixture.events.turnStarted());
      await run.fixture.clock.advance(SETTLED);
      assert.equal((await run.execution()).status, "running");
    } finally {
      await run.close();
    }
  });

  it("lets an explicit finish during the settle period win", async () => {
    const run = await restarted({}, (fixture, executionId) => {
      fixture.state.timeline = finished(executionId);
    });
    try {
      await run.fixture.finishCall((await run.execution()).id, "running");
      await run.fixture.clock.advance(SETTLED);
      assert.equal((await run.execution()).status, "running");
    } finally {
      await run.close();
    }
  });
});

describe("the run timeline after a restart", () => {
  it("is capturing again before the agent is watched", async () => {
    const organizationId = "org-resume-timeline";
    const database = await createTestDatabase({ organizationIds: [organizationId] });
    const calls: string[] = [];
    const timeline = new RunTimeline(database, {
      bus: new RunTimelineBus(),
      scrub: createTimelineScrubber(),
      maxEvents: 500,
      retentionDays: 30,
    });
    const resume = timeline.resume.bind(timeline);
    vi.spyOn(timeline, "resume").mockImplementation((...input) => {
      calls.push("resume");
      resume(...input);
    });
    const fixture = await turnEndFixture({
      database,
      organizationId,
      timeline,
      duringSubscribe: () => calls.push("watch"),
    });
    await fixture.dispatch();
    calls.length = 0;
    await fixture.restart();
    assert.deepEqual(calls.slice(0, 2), ["resume", "watch"]);
    await fixture.lifecycle.stop();
    await timeline.stop();
  });

  it.each([
    ["ended while Hub was down", "completed" as const, ["tool_started", "tool_finished"]],
    ["is still running", "running" as const, ["tool_started"]],
  ])("records a tool call that %s", async (_name, status, expected) => {
    const organizationId = "org-restore-tools";
    const database = await createTestDatabase({ organizationIds: [organizationId] });
    const timeline = new RunTimeline(database, {
      bus: new RunTimelineBus(),
      scrub: createTimelineScrubber(),
      maxEvents: 500,
      retentionDays: 30,
    });
    const fixture = await turnEndFixture({ database, organizationId, timeline, workflow: true });
    const { execution } = await fixture.dispatch();
    fixture.state.timeline = page(execution.id, [{ ...tool, status }]);

    await fixture.restart();
    // A second reconnect reads the same page again.
    await fixture.restart();
    await timeline.flush();

    const runId = (await fixture.execution(execution.id)).launchIntent?.triggerRunId;
    assert.ok(runId);
    const rows = await database.listRunTimelineEvents(organizationId, runId, {
      afterSeq: 0,
      limit: 50,
    });
    assert.deepEqual(
      rows.map((row) => row.kind).filter((kind) => kind.startsWith("tool_")),
      expected,
    );
    await fixture.lifecycle.stop();
    await timeline.stop();
    await database.close();
  });

  it("records the newest call of a turn with more calls than the timeline queues", async () => {
    const organizationId = "org-restore-many";
    const database = await createTestDatabase({ organizationIds: [organizationId] });
    const timeline = new RunTimeline(database, {
      bus: new RunTimelineBus(),
      scrub: createTimelineScrubber(),
      maxEvents: 500,
      retentionDays: 30,
    });
    const fixture = await turnEndFixture({ database, organizationId, timeline, workflow: true });
    const { execution } = await fixture.dispatch();
    const calls = Array.from({ length: 150 }, (_, index) => ({
      ...tool,
      callId: `call-${String(index)}`,
    }));
    fixture.state.timeline = page(execution.id, calls);

    await fixture.restart();
    await timeline.flush(30_000);

    const runId = (await fixture.execution(execution.id)).launchIntent?.triggerRunId;
    assert.ok(runId);
    const rows = await database.listRunTimelineEvents(organizationId, runId, {
      afterSeq: 0,
      limit: 1_000,
    });
    const finished = rows.filter((row) => row.kind === "tool_finished");
    assert.equal(finished.length, calls.length);
    assert.equal(finished.at(-1)?.data["callId"], "call-149");
    assert.equal(
      rows.some((row) => row.kind === "truncated"),
      false,
    );
    await fixture.lifecycle.stop();
    await timeline.stop();
    await database.close();
  });
});
