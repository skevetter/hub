import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  dropManagerQueries,
  refusalOf,
  resetManagerQueries,
  lostManagerAccess,
  stepsQueryKey,
} from "./editor-query.js";
import type { TriggerStepsView } from "./step-view.js";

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

  it("clears the manager's read snapshot of every trigger, and keeps a member's", async () => {
    const client = new QueryClient();
    const read = (id: string) => ["triggers", "acme", "read", id];
    client.setQueryData(read("a"), { canManage: true });
    client.setQueryData(read("b"), { canManage: true });
    client.setQueryData(read("c"), { canManage: false });
    client.setQueryData(["triggers", "other", "read", "a"], { canManage: true });
    dropManagerQueries(client, "acme");
    expect(client.getQueryData(read("a"))).toBeUndefined();
    expect(client.getQueryData(read("b"))).toBeUndefined();
    expect(client.getQueryData(read("c"))).toStrictEqual({ canManage: false });
    expect(client.getQueryData(["triggers", "other", "read", "a"])).toStrictEqual({
      canManage: true,
    });
    client.setQueryData(read("a"), { canManage: true });
    await resetManagerQueries(client, "acme");
    expect(client.getQueryData(read("a"))).toBeUndefined();
    expect(client.getQueryData(read("c"))).toStrictEqual({ canManage: false });
  });

  it("notices a manager's steps request that came back redacted", () => {
    const ready: TriggerStepsView = { status: "ready", daemon: "d", cwd: "/", steps: [] };
    expect(lostManagerAccess(true, { ...ready, redacted: true })).toBe(true);
    expect(lostManagerAccess(true, ready)).toBe(false);
    expect(lostManagerAccess(false, { ...ready, redacted: true })).toBe(false);
    expect(lostManagerAccess(true, null)).toBe(false);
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
