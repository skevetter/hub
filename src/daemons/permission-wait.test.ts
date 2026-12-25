import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { failurePhrase } from "../run-timeline/failures.js";
import { PERMISSION_WAIT_MS } from "./permission-wait.js";
import { turnEndFixture } from "./test-utils/turn-end-fixture.js";

const ORGANIZATION = "org-permission-wait";

async function open(workflow: boolean) {
  const database = await createTestDatabase({
    organizationIds: [ORGANIZATION],
  });
  return turnEndFixture({ database, organizationId: ORGANIZATION, workflow });
}

type Fixture = Awaited<ReturnType<typeof open>>;

const requested = (fixture: Fixture, request: Record<string, unknown>) =>
  fixture.stream({ type: "permission_requested", provider: "claude", request });

const gitRequest = {
  id: "permission-1",
  name: "Bash",
  input: { command: "git config --get remote.origin.url" },
  suggestions: [
    {
      type: "addRules",
      rules: [{ toolName: "Bash", ruleContent: "git config:*" }],
    },
  ],
};

describe.each([
  { owner: "workflow step", workflow: true },
  { owner: "single execution", workflow: false },
])("a permission request in a $owner", ({ workflow }) => {
  it("fails the run soon and names what it asked for", async () => {
    const fixture = await open(workflow);
    try {
      const { execution } = await fixture.dispatch();
      await fixture.deliver(requested(fixture, gitRequest));
      await fixture.clock.advance(PERMISSION_WAIT_MS - 1);
      assert.equal((await fixture.execution(execution.id)).status, "running");

      await fixture.clock.advance(1);

      const failed = await fixture.execution(execution.id);
      assert.equal(failed.status, "failed");
      assert.deepEqual(failed.result, {
        status: "failed",
        reason: "permission required: Bash(git config:*)",
      });
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("leaves a run alone once the request is answered", async () => {
    const fixture = await open(workflow);
    try {
      const { execution } = await fixture.dispatch();
      await fixture.deliver(requested(fixture, gitRequest));
      await fixture.deliver(
        fixture.stream({
          type: "permission_resolved",
          provider: "claude",
          requestId: "permission-1",
          resolution: { behavior: "allow" },
        }),
      );

      await fixture.clock.advance(PERMISSION_WAIT_MS * 2);

      assert.equal((await fixture.execution(execution.id)).status, "running");
    } finally {
      await fixture.lifecycle.stop();
    }
  });
});

describe("what a permission failure shows", () => {
  it("never repeats a command, only a tool name and a prefix rule", async () => {
    const fixture = await open(false);
    try {
      const { execution } = await fixture.dispatch();
      const secret = "curl -H 'Authorization: token abc123' https://example.test:*";
      await fixture.deliver(
        requested(fixture, {
          id: "permission-1",
          name: "Bash",
          suggestions: [
            {
              type: "addRules",
              rules: [{ toolName: "Bash", ruleContent: secret }],
            },
          ],
        }),
      );

      await fixture.clock.advance(PERMISSION_WAIT_MS);

      assert.deepEqual((await fixture.execution(execution.id)).result, {
        status: "failed",
        reason: "permission required: Bash",
      });
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("gives members the reason without the detail", () => {
    assert.equal(
      failurePhrase("permission required: Bash(git config:*)").phrase,
      "the agent needed a permission nobody could grant",
    );
  });
});

describe.each([
  { owner: "workflow step", workflow: true },
  { owner: "single execution", workflow: false },
])("a failed $owner", ({ workflow }) => {
  it("keeps what the agent had said", async () => {
    const fixture = await open(workflow);
    try {
      const { execution } = await fixture.dispatch();
      await fixture.deliver(fixture.events.text("The test expects 3, ", "message-1"));
      await fixture.deliver(fixture.events.text("and add() returns 2.", "message-1"));
      await fixture.deliver(fixture.events.toolCall("Bash", "completed"));
      await fixture.deliver(fixture.events.text("Checking the fix.", "message-2"));
      await fixture.deliver(requested(fixture, gitRequest));

      await fixture.clock.advance(PERMISSION_WAIT_MS);

      assert.deepEqual((await fixture.execution(execution.id)).result, {
        status: "failed",
        reason: "permission required: Bash(git config:*)",
        report: "The test expects 3, and add() returns 2.\n\nChecking the fix.",
      });
    } finally {
      await fixture.lifecycle.stop();
    }
  });
});

describe("a permission failure", () => {
  // What a Paseo daemon sends for an interrupted Claude turn: it ended, with no figures (#617).
  it("interrupts the turn, and records no cost where the daemon reports none", async () => {
    const fixture = await open(true);
    try {
      const { execution } = await fixture.dispatch();
      fixture.state.interruptUsage = { kind: "turn_ended", provider: "claude" };
      await fixture.deliver(requested(fixture, gitRequest));

      await fixture.clock.advance(PERMISSION_WAIT_MS);

      const failed = await fixture.execution(execution.id);
      assert.equal(failed.status, "failed");
      // Unknown, which the run page says, and not a cost of zero.
      assert.equal(failed.usage?.costUsd, null);
      assert.equal(failed.usage?.inputTokens, null);
      assert.equal(fixture.controls[0], "interrupt");
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("reads what the agent said from the daemon when Hub did not hear it", async () => {
    const fixture = await open(true);
    try {
      const { execution } = await fixture.dispatch();
      const entry = (
        type: "assistant_message" | "user_message",
        text: string,
        sequence: number,
      ) => ({
        item: { type, text },
        turnId: "turn-1",
        timestamp: new Date(fixture.clock.now()).toISOString(),
        seqStart: sequence,
        seqEnd: sequence,
      });
      fixture.state.timeline = {
        epoch: "epoch-1",
        reset: false,
        staleCursor: false,
        gap: false,
        startCursor: null,
        endCursor: null,
        hasOlder: false,
        hasNewer: false,
        entries: [
          entry("assistant_message", "An earlier answer.", 1),
          entry("user_message", "Fix the build.", 2),
          entry("assistant_message", "add() returns 2.", 3),
        ],
      };
      await fixture.deliver(requested(fixture, gitRequest));

      await fixture.clock.advance(PERMISSION_WAIT_MS);

      assert.deepEqual((await fixture.execution(execution.id)).result, {
        status: "failed",
        reason: "permission required: Bash(git config:*)",
        report: "add() returns 2.",
      });
    } finally {
      await fixture.lifecycle.stop();
    }
  });
});
