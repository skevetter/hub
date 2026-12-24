import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { seedRun } from "../db/test-utils/seed-run.js";
import type { AgentExecutionRecord } from "../db/types.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { mayCompleteOnTurnEnd } from "./lifecycle.js";
import type { AgentEvent } from "./agents/index.js";
import {
  MAX_TURN_END_OUTPUT_CHARS,
  TURN_END_COMPLETION,
  TURN_END_SETTLE_MS,
  TurnEndTracker,
} from "./turn-end.js";
import { turnEndFixture } from "./test-utils/turn-end-fixture.js";
import { registerTurnEndScenarios } from "./test-utils/turn-end-scenarios.js";

const at = "2026-01-01T00:00:00.000Z";
const stream = (event: Extract<AgentEvent, { type: "agent_stream" }>["event"]): AgentEvent => ({
  type: "agent_stream",
  agentId: "agent-1",
  event,
  timestamp: at,
});
const turnCompleted = () => stream({ type: "turn_completed", provider: "claude" });
const text = (value: string, messageId?: string) =>
  stream({
    type: "timeline",
    provider: "claude",
    item: {
      type: "assistant_message",
      text: value,
      ...(messageId === undefined ? {} : { messageId }),
    },
  });

describe("turn end tracker", () => {
  it("reports a normal turn end and nothing else", () => {
    const tracker = new TurnEndTracker();
    assert.equal(tracker.observe(stream({ type: "turn_started", provider: "claude" })), "none");
    assert.equal(tracker.observe(turnCompleted()), "finished");
    assert.equal(tracker.isCurrent(tracker.currentGeneration), true);
  });

  it.each([
    ["turn_started", { type: "turn_started", provider: "claude" }],
    ["turn_failed", { type: "turn_failed", provider: "claude", error: "x" }],
    ["turn_canceled", { type: "turn_canceled", provider: "claude", reason: "x" }],
    ["permission_requested", { type: "permission_requested", provider: "claude", request: {} }],
    [
      "permission_resolved",
      { type: "permission_resolved", provider: "claude", requestId: "r", resolution: {} },
    ],
    [
      "attention_required for a permission",
      {
        type: "attention_required",
        provider: "claude",
        reason: "permission",
        timestamp: at,
        shouldNotify: true,
      },
    ],
    [
      "a tool call",
      { type: "timeline", provider: "claude", item: { type: "tool_call", name: "Bash" } },
    ],
  ] as const)("withdraws a finished turn on %s", (_label, event) => {
    const tracker = new TurnEndTracker();
    tracker.observe(turnCompleted());
    const generation = tracker.currentGeneration;
    assert.equal(tracker.observe(stream(event)), "active");
    assert.equal(tracker.isCurrent(generation), false);
  });

  it("keeps a finished turn through the attention event that announces it", () => {
    const tracker = new TurnEndTracker();
    tracker.observe(turnCompleted());
    const generation = tracker.currentGeneration;
    const verdict = tracker.observe(
      stream({
        type: "attention_required",
        provider: "claude",
        reason: "finished",
        timestamp: at,
        shouldNotify: true,
      }),
    );
    assert.equal(verdict, "none");
    assert.equal(tracker.isCurrent(generation), true);
  });

  it("does not trust status updates or snapshots", () => {
    const tracker = new TurnEndTracker();
    tracker.observe(turnCompleted());
    const generation = tracker.currentGeneration;
    const agent = { id: "agent-1", workspaceId: "w", status: "running" as const };
    assert.equal(tracker.observe({ type: "agent_update", agent, timestamp: at }), "none");
    assert.equal(tracker.observe({ type: "agent_snapshot", agent, timestamp: at }), "none");
    assert.equal(tracker.isCurrent(generation), true);
  });

  it("returns the trailing assistant message and drops text before the last tool call", () => {
    const tracker = new TurnEndTracker();
    tracker.observe(text("Looking.", "m1"));
    tracker.observe(
      stream({ type: "timeline", provider: "claude", item: { type: "tool_call", name: "Bash" } }),
    );
    tracker.observe(text("Done ", "m2"));
    tracker.observe(text("now.", "m2"));
    tracker.observe(
      stream({ type: "timeline", provider: "claude", item: { type: "reasoning", text: "hm" } }),
    );
    assert.deepEqual(tracker.finalOutput(), { text: "Done now.", truncated: false });
  });

  it("has no output for a turn that said nothing", () => {
    const tracker = new TurnEndTracker();
    tracker.observe(text("   "));
    assert.equal(tracker.finalOutput(), undefined);
  });

  it("bounds the output it keeps", () => {
    const tracker = new TurnEndTracker();
    tracker.observe(text("x".repeat(MAX_TURN_END_OUTPUT_CHARS + 10)));
    const output = tracker.finalOutput();
    assert.equal(output?.text.length, MAX_TURN_END_OUTPUT_CHARS);
    assert.equal(output?.truncated, true);
  });
});

/** A lone surrogate does not survive UTF-8, which is what Postgres stores. */
function wellFormed(value: string | undefined): boolean {
  return value !== undefined && Buffer.from(value, "utf8").toString("utf8") === value;
}

describe("runtime guard for a launch intent that skipped compile-time validation", () => {
  async function stored(
    intent: Partial<LaunchMachineIntent>,
    record: Partial<AgentExecutionRecord> = {},
  ) {
    const database = await createTestDatabase({ organizationIds: ["org-guard"] });
    const seeded = await seedRun(database, "org-guard");
    const base: LaunchMachineIntent = {
      kind: "launch_machine",
      organizationId: "org-guard",
      projectId: seeded.projectId,
      triggerRunId: seeded.runId,
      triggerName: "guard",
      environmentName: "runner",
      environment: {
        kind: "daemon",
        daemonId: "daemon-guard",
        authoredSlug: "runner",
        cwd: "/repo",
      },
      agent: { provider: "claude" },
      prompt: "work",
      allowOutputs: [],
      autoArchive: false,
      background: false,
      completeOnTurnEnd: true,
      triggerContext: {},
      outputContext: {},
      configurationRevisionId: seeded.revisionId,
    };
    const execution = await database.insertAgentExecution({
      id: "00000000-0000-4000-8000-0000000000a1",
      organizationId: "org-guard",
      projectId: seeded.projectId,
      machineId: null,
      triggerContext: {},
      outputContext: {},
      configurationRevisionId: seeded.revisionId,
      launchIntent: { ...base, ...intent },
    });
    return { ...execution, ...record };
  }

  it("allows an opted-in running execution with no output contract", async () => {
    assert.equal(mayCompleteOnTurnEnd(await stored({})), true);
  });

  it.each([
    ["the option is off", { completeOnTurnEnd: false }],
    ["a structured output is declared", { outputSchema: { type: "object" } }],
    [
      "a required output is declared",
      { allowOutputs: [{ type: "manual.reply", max: 1, required: true }] },
    ],
  ])("blocks when %s", async (_label, intent) => {
    assert.equal(mayCompleteOnTurnEnd(await stored(intent)), false);
  });

  it("blocks a terminal execution, an explicit finish, and a finish call in flight", async () => {
    assert.equal(mayCompleteOnTurnEnd(await stored({}, { status: "succeeded" })), false);
    assert.equal(mayCompleteOnTurnEnd(await stored({}, { completedByAgentAt: new Date() })), false);
    const call = (status: "running" | "completed" | "failed" | "canceled") => ({
      hubActionAcknowledgements: {
        terminalAt: null,
        idleAt: null,
        finishExecutionCall: {
          callId: "c",
          status,
          observedAt: new Date(),
          output: null,
          at: new Date(),
        },
      },
    });
    assert.equal(mayCompleteOnTurnEnd(await stored({}, call("running"))), false);
    assert.equal(mayCompleteOnTurnEnd(await stored({}, call("completed"))), false);
    assert.equal(mayCompleteOnTurnEnd(await stored({}, call("failed"))), true);
    assert.equal(mayCompleteOnTurnEnd(await stored({}, call("canceled"))), true);
  });
});

describe("turn end output normalization", () => {
  it.each([
    ["a NUL", "a\u0000b", "ab"],
    ["a lone high surrogate", "a\uD83Db", "a\uFFFDb"],
    ["a lone low surrogate", "a\uDE00b", "a\uFFFDb"],
    ["a trailing lone high surrogate", "ab\uD83D", "ab\uFFFD"],
  ])("repairs %s", (_label, said, kept) => {
    const tracker = new TurnEndTracker();
    tracker.observe(text(said));
    const output = tracker.finalOutput();
    assert.equal(output?.text, kept);
    assert.equal(wellFormed(output?.text), true);
  });

  it("has no output when nothing but NUL remains", () => {
    const tracker = new TurnEndTracker();
    tracker.observe(text("\u0000\u0000"));
    assert.equal(tracker.finalOutput(), undefined);
  });

  it("caps in characters after repairing, and keeps a pair that fits", () => {
    const tracker = new TurnEndTracker();
    tracker.observe(text(`${"\u0000".repeat(50)}${"x".repeat(MAX_TURN_END_OUTPUT_CHARS + 5)}`));
    const output = tracker.finalOutput();
    assert.equal(output?.text, "x".repeat(MAX_TURN_END_OUTPUT_CHARS));
    assert.equal(output?.truncated, true);
  });
});

describe("turn end output cut", () => {
  it("drops a high surrogate left at the cut and keeps a whole pair that fits", () => {
    const split = new TurnEndTracker();
    split.observe(text(`${"x".repeat(MAX_TURN_END_OUTPUT_CHARS - 1)}\u{1F600}`));
    const cut = split.finalOutput();
    assert.equal(cut?.text, "x".repeat(MAX_TURN_END_OUTPUT_CHARS - 1));
    assert.equal(cut?.truncated, true);
    assert.equal(wellFormed(cut?.text), true);

    const fits = new TurnEndTracker();
    fits.observe(text(`${"x".repeat(MAX_TURN_END_OUTPUT_CHARS - 2)}\u{1F600}x`));
    const kept = fits.finalOutput();
    assert.equal(kept?.text.endsWith("\u{1F600}"), true);
    assert.equal(wellFormed(kept?.text), true);
  });
});

describe("daemon lifecycle with the in-memory database", () => {
  registerTurnEndScenarios(async () => ({
    database: await createTestDatabase({ organizationIds: ["org-turn-end"] }),
    organizationId: "org-turn-end",
  }));
});

describe("turn-end completion ownership", () => {
  it.each(["a newer turn", "an explicit finish"] as const)(
    "does not write when %s takes ownership during the idle check",
    async (owner) => {
      const fixture = await ownershipFixture();
      try {
        const { execution } = await fixture.dispatch();
        await fixture.endTurn("finished");
        const getOriginal = fixture.agents.get.bind(fixture.agents);
        const get = vi.spyOn(fixture.agents, "get").mockImplementationOnce(async (agentId) => {
          if (owner === "a newer turn") await fixture.deliver(fixture.events.turnStarted());
          else fixture.lifecycle.finishCalls.start(execution.id);
          return getOriginal(agentId);
        });
        const write = vi.spyOn(fixture.database, "transitionAgentExecution");

        await fixture.clock.advance(TURN_END_SETTLE_MS);

        assert.equal(get.mock.calls.length, 1);
        assert.equal(write.mock.calls.length, 0);
        assert.equal((await fixture.execution(execution.id)).status, "running");
      } finally {
        await fixture.lifecycle.stop();
      }
    },
  );

  it("does not check daemon idle or write while another execution shares the turn", async () => {
    const fixture = await ownershipFixture("shared-turn");
    try {
      const first = await fixture.dispatch();
      const second = await fixture.dispatch();
      await fixture.endTurn("finished");
      const get = vi.spyOn(fixture.agents, "get");
      const readSiblings = vi.spyOn(fixture.database, "listAgentSessionExecutions");
      const write = vi.spyOn(fixture.database, "transitionAgentExecution");
      const sessionId = (await fixture.execution(first.execution.id)).agentSessionId;
      assert.ok(sessionId);
      assert.equal((await fixture.execution(second.execution.id)).agentSessionId, sessionId);

      await fixture.clock.advance(TURN_END_SETTLE_MS);

      assert.deepEqual(readSiblings.mock.calls, [[sessionId], [sessionId]]);
      assert.equal(get.mock.calls.length, 0);
      assert.equal(write.mock.calls.length, 0);
      assert.equal((await fixture.execution(first.execution.id)).status, "running");
      assert.equal((await fixture.execution(second.execution.id)).status, "running");
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("writes one inferred completion when the tracked turn still owns the outcome", async () => {
    const fixture = await ownershipFixture();
    try {
      const { execution } = await fixture.dispatch();
      await fixture.endTurn("finished");
      const write = vi.spyOn(fixture.database, "transitionAgentExecution");

      await fixture.clock.advance(TURN_END_SETTLE_MS);

      assert.equal(write.mock.calls.length, 1);
      assert.deepEqual((await fixture.execution(execution.id)).result, {
        status: "succeeded",
        completion: TURN_END_COMPLETION,
        output: "finished",
      });
    } finally {
      await fixture.lifecycle.stop();
    }
  });
});

async function ownershipFixture(continuationKey?: string) {
  const organizationId = "org-turn-owner";
  return turnEndFixture({
    database: await createTestDatabase({ organizationIds: [organizationId] }),
    organizationId,
    completeOnTurnEnd: true,
    ...(continuationKey === undefined ? {} : { continuationKey }),
  });
}
