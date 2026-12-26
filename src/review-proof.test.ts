import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { half } from "./review-proof.js";

describe("half", () => {
  it("returns half of the value", () => {
    assert.equal(half(5), 2.5);
  });
});
