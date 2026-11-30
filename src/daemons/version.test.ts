import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { daemonVersionFrom } from "./version.js";

describe("daemonVersionFrom", () => {
  it("keeps release and prerelease versions", () => {
    assert.equal(daemonVersionFrom("0.18.1"), "0.18.1");
    assert.equal(daemonVersionFrom(" 0.18.2-beta.1+build_7 "), "0.18.2-beta.1+build_7");
  });

  it("drops missing, non-string, empty, long and non-token values", () => {
    for (const value of [
      undefined,
      null,
      18,
      {},
      "",
      "   ",
      "v".repeat(65),
      "0.18 1",
      "<b>1</b>",
    ]) {
      assert.equal(daemonVersionFrom(value), null);
    }
  });
});
