import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { serverFunctionErrorMiddleware } from "./server-function-errors.js";
import { startInstance } from "./start.js";

describe("start options", () => {
  it("wraps every server function in the error middleware, outermost first", async () => {
    const { functionMiddleware } = await startInstance.getOptions();
    assert.equal(functionMiddleware?.[0], serverFunctionErrorMiddleware);
  });
});
