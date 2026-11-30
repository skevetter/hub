import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { readForLoader } from "./loader-read.js";

describe("readForLoader", () => {
  it("returns the result the server sent", async () => {
    const result = await readForLoader(async () => ({ status: "ok" as const, data: 1 }));
    assert.deepEqual(result, { status: "ok", data: 1 });
  });

  it("returns an error result unchanged", async () => {
    const failure = { status: "error" as const, error: { message: "Nope" } };
    assert.deepEqual(await readForLoader(async () => failure), failure);
  });

  it("returns null when the request itself fails", async () => {
    const result = await readForLoader(async () => {
      throw new TypeError("Failed to fetch");
    });
    assert.equal(result, null);
  });
});
