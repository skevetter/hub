import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { logTail, MAX_LOG_CHARS, MAX_LOG_LINES } from "./job-log.js";

const stamped = (line: string) => `2026-01-01T00:00:00.1234567Z ${line}`;

describe("job log tail", () => {
  it("keeps the last lines without timestamps or colour codes", () => {
    const log = Array.from({ length: 500 }, (_, index) =>
      stamped(`\u001b[31mline ${index}\u001b[0m`),
    ).join("\r\n");
    const lines = logTail(`${log}\n`).split("\n");
    assert.equal(lines.length, MAX_LOG_LINES);
    assert.equal(lines.at(0), "line 300");
    assert.equal(lines.at(-1), "line 499");
  });

  it("ends shortly after the last error, not in the cleanup that follows", () => {
    const log = [
      "assertion failed",
      "##[error]Process completed with exit code 1.",
      ...Array.from({ length: 400 }, (_, index) => `cleanup ${index}`),
    ].join("\n");
    const tail = logTail(log);
    assert.match(tail, /^assertion failed\n##\[error\]/u);
    assert.equal(tail.split("\n").length, 12);
  });

  it("bounds one enormous line", () => {
    assert.equal(logTail("x".repeat(MAX_LOG_CHARS * 2)).length, MAX_LOG_CHARS);
  });
});
