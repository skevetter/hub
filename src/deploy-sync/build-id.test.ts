import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { loggable } from "./build-id.js";

describe("loggable", () => {
  it("keeps letters, digits, underscore and dash", () => {
    assert.equal(loggable("a1B2_c-3"), "a1B2_c-3");
  });

  it("replaces everything else so a client cannot forge a log line", () => {
    assert.equal(loggable('x"}\n{"level":60,"msg":"forged'), "x_____level__60__msg___forged");
    assert.doesNotMatch(loggable("a\r\nb c/d.e"), /[^A-Za-z0-9_-]/u);
  });

  it("cuts to 64 characters", () => {
    assert.equal(loggable("a".repeat(500)).length, 64);
  });

  it("names a missing value", () => {
    assert.equal(loggable(null), "none");
    assert.equal(loggable(""), "none");
  });
});
