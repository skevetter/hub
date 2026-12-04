import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { dropManagerQueries, reauthorizeEditor, stepsQueryKey } from "./editor-query.js";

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

  it("keeps a manager's and a member's steps apart", () => {
    expect(stepsQueryKey("acme", "t1", true)).not.toStrictEqual(stepsQueryKey("acme", "t1", false));
  });

  it("asks the server again for the editor's own snapshot after a failed save", () => {
    const refetchQueries = vi.fn();
    reauthorizeEditor({ refetchQueries }, { organizationSlug: "acme", triggerId: "t1" });
    reauthorizeEditor({ refetchQueries }, { organizationSlug: "acme", triggerId: undefined });
    expect(refetchQueries.mock.calls).toStrictEqual([
      [{ queryKey: ["triggers", "acme", "editor", "t1"], exact: true }],
      [{ queryKey: ["triggers", "acme", "editor", "new"], exact: true }],
    ]);
  });
});
