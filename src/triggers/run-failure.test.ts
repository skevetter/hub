import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { runFailureReason, scriptFailureReason } from "./run-failure.js";

const output = (tail: string) => ({ exit_code: 1, output_tail: tail, truncated: false });

describe("scriptFailureReason", () => {
  it("puts what the script refused with in front of the exit code", () => {
    assert.equal(
      scriptFailureReason(
        "script exited 1",
        output("fetching\nrefused: CI is still failing, and the fix step made no commit\n\n"),
      ),
      "CI is still failing, and the fix step made no commit (script exited 1)",
    );
  });

  it("keeps the reason when there is no output to read", () => {
    assert.equal(scriptFailureReason("script exited 2", output("")), "script exited 2");
    assert.equal(scriptFailureReason("script exited 2", null), "script exited 2");
    assert.equal(scriptFailureReason("script timed out", output("late")), "script timed out");
  });

  it("cuts a very long line", () => {
    const text = scriptFailureReason("script exited 1", output("x".repeat(500)));
    assert.equal(text, `${"x".repeat(200)}… (script exited 1)`);
  });

  it("explains the run's reason from the step that gave it", () => {
    const steps = [
      { failureReason: null, isAgent: true, output: null },
      { failureReason: "script exited 1", isAgent: false, output: output("tests failed") },
    ];
    assert.equal(runFailureReason("script exited 1", steps), "tests failed (script exited 1)");
    assert.equal(runFailureReason("canceled", steps), "canceled");
  });
});
