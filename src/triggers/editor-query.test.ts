import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  dropManagerQueries,
  refusalOf,
  resetManagerQueries,
  stepsQueryKey,
} from "./editor-query.js";

describe("queries that hold what only a manager may see", () => {
  it("drops the editor and manager steps of an organization and keeps a member's steps", () => {
    const client = new QueryClient();
    const keys = [
      ["triggers", "acme", "editor", "t1"],
      stepsQueryKey("acme", "t1", true),
      stepsQueryKey("acme", "t1", false),
      stepsQueryKey("other", "t1", true),
      ["triggers", "acme", "read", "t1"],
    ];
    for (const key of keys) client.setQueryData(key, "cached");
    dropManagerQueries(client, "acme");
    const left = client
      .getQueryCache()
      .getAll()
      .map(({ queryKey }) => queryKey);
    expect(left).toStrictEqual([keys[2], keys[3], keys[4]]);
  });

  it("clears what a refused viewer was shown", async () => {
    const client = new QueryClient();
    const observed = stepsQueryKey("acme", "t1", true);
    client.setQueryData(observed, "manager steps");
    client.setQueryData(["triggers", "acme", "editor", "t1"], "editor");
    client.setQueryData(stepsQueryKey("acme", "t1", false), "member steps");
    await resetManagerQueries(client, "acme");
    expect(client.getQueryData(observed)).toBeUndefined();
    expect(client.getQueryData(["triggers", "acme", "editor", "t1"])).toBeUndefined();
    expect(client.getQueryData(stepsQueryKey("acme", "t1", false))).toBe("member steps");
  });

  it("keeps a manager's and a member's steps apart", () => {
    expect(stepsQueryKey("acme", "t1", true)).not.toStrictEqual(stepsQueryKey("acme", "t1", false));
  });

  it("reads a refusal from the outcome of a save, and only a refusal", () => {
    const failure = { status: "error", error: { message: "Invalid." } } as const;
    expect(refusalOf({ ...failure, error: { message: "No." }, refused: true })).toBe("No.");
    expect(refusalOf(failure)).toBeNull();
    expect(refusalOf({ status: "ok", data: null })).toBeNull();
  });
});
