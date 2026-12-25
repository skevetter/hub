import assert from "node:assert/strict";

import { test } from "vitest";

import { clamp } from "./clamp.js";

test("keeps a value which is inside the range", () => {
  assert.equal(clamp(5, 0, 10), 5);
});
