import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ReactModule from "react";
import type * as ReactQuery from "@tanstack/react-query";
import type * as ReactStart from "@tanstack/react-start";
import type * as Queries from "../queries/index.js";
import type * as EditorQuery from "./editor-query.js";
import { renderWithEffects } from "../test-utils/hook-runtime.js";

const state = vi.hoisted(() => ({
  client: { name: "client" },
  snapshot: {} as Record<string, unknown>,
  options: undefined as undefined | { withholdAfterRefusal?: boolean },
  reset: vi.fn(async () => {}),
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof ReactModule>()),
  ...(await import("../test-utils/hook-runtime.js")).hookRuntime,
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof ReactQuery>()),
  useQueryClient: () => state.client,
  useMutation: () => ({ isPending: false, mutate: () => {} }),
}));
vi.mock("@tanstack/react-start", async (original) => ({
  ...(await original<typeof ReactStart>()),
  useServerFn: () => async () => ({ status: "ok", data: null }),
}));
vi.mock("../queries/index.js", async (original) => ({
  ...(await original<typeof Queries>()),
  useSnapshotQuery: (options: NonNullable<typeof state.options>) => {
    state.options = options;
    return state.snapshot;
  },
}));
vi.mock("./editor-query.js", async (original) => ({
  ...(await original<typeof EditorQuery>()),
  resetManagerQueries: state.reset,
}));

const { TriggerReadPanel } = await import("./read-view.js");
const { TriggerReadSteps } = await import("./read-steps.js");

const scope = { organizationSlug: "acme", triggerId: "t1" };
const redactedSteps = { status: "ready", daemon: "d", cwd: "/", steps: [], redacted: true };
const fullSteps = { status: "ready", daemon: "d", cwd: "/", steps: [] };
const success = (data: unknown, refused = false) => ({
  status: "success",
  data,
  error: null,
  refused,
  refetch: () => {},
});
const withheld = {
  status: "error",
  data: undefined,
  error: "Forbidden",
  refused: true,
  refetch: () => {},
};

describe("the manager data a read page clears when the server shows access was lost", () => {
  beforeEach(() => {
    state.reset.mockClear();
  });

  it("clears it once when the trigger read is refused, and asks for the lock", () => {
    state.snapshot = withheld;
    const page = renderWithEffects(TriggerReadPanel, scope);
    expect(state.options?.withholdAfterRefusal).toBe(true);
    expect(state.reset).toHaveBeenCalledExactlyOnceWith(state.client, "acme");
    page.rerender();
    expect(state.reset).toHaveBeenCalledOnce();
  });

  it("clears it when a read that was allowed is refused on a later answer", () => {
    state.snapshot = success({ canManage: true, triggers: [] });
    const page = renderWithEffects(TriggerReadPanel, scope);
    expect(state.reset).not.toHaveBeenCalled();
    state.snapshot = withheld;
    page.rerender();
    expect(state.reset).toHaveBeenCalledExactlyOnceWith(state.client, "acme");
  });

  it("clears it when steps that were allowed are refused, or come back redacted, later", () => {
    state.snapshot = success(fullSteps);
    const steps = renderWithEffects(TriggerReadSteps, { ...scope, canManage: true });
    expect(state.reset).not.toHaveBeenCalled();
    state.snapshot = withheld;
    steps.rerender();
    expect(state.reset).toHaveBeenCalledOnce();
    state.reset.mockClear();
    state.snapshot = success(fullSteps);
    const again = renderWithEffects(TriggerReadSteps, { ...scope, canManage: true });
    state.snapshot = success(redactedSteps);
    again.rerender();
    expect(state.reset).toHaveBeenCalledExactlyOnceWith(state.client, "acme");
  });

  it("leaves it when the trigger read was not refused", () => {
    state.snapshot = success({ canManage: true, triggers: [] });
    renderWithEffects(TriggerReadPanel, scope);
    expect(state.reset).not.toHaveBeenCalled();
  });

  it("clears it when the steps request is refused, and asks for the lock", () => {
    state.snapshot = withheld;
    renderWithEffects(TriggerReadSteps, { ...scope, canManage: true });
    expect(state.options?.withholdAfterRefusal).toBe(true);
    expect(state.reset).toHaveBeenCalledExactlyOnceWith(state.client, "acme");
  });

  it("clears it when a manager's steps come back redacted", () => {
    state.snapshot = success(redactedSteps);
    renderWithEffects(TriggerReadSteps, { ...scope, canManage: true });
    expect(state.reset).toHaveBeenCalledExactlyOnceWith(state.client, "acme");
  });

  it("leaves it for a manager's full steps and for a member's redacted steps", () => {
    state.snapshot = success(fullSteps);
    renderWithEffects(TriggerReadSteps, { ...scope, canManage: true });
    state.snapshot = success(redactedSteps);
    renderWithEffects(TriggerReadSteps, { ...scope, canManage: false });
    expect(state.reset).not.toHaveBeenCalled();
  });
});
