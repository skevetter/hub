import assert from "node:assert/strict";
import { QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider } from "@tanstack/react-router";
import type * as ReactStartModule from "@tanstack/react-start";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { Route as RootRoute } from "../routes/__root.js";
import { Route as ShellRoute } from "../routes/_shell.js";
import { loadRoute } from "../test-utils/load-route.js";
import type * as ProjectsContextModule from "../projects/context.js";
import type * as QueriesModule from "../queries/index.js";
import type * as FunctionsModule from "./functions.js";

const REFUSAL = "You can't edit triggers in this organization.";

const state = vi.hoisted(() => ({
  options: undefined as
    | undefined
    | {
        queryKey: unknown;
        queryFn: (context: { signal: AbortSignal }) => unknown;
        gcTime?: number;
        withholdAfterRefusal?: boolean;
        retry?: (failureCount: number, message: string | null) => boolean;
      },
  refusal: null as string | null,
  load: vi.fn(),
  refuse: vi.fn(),
  save: undefined as undefined | { refuse: (message: string) => void },
}));

vi.mock("@tanstack/react-start", async (original) => ({
  ...(await original<typeof ReactStartModule>()),
  useServerFn: (fn: unknown) => fn,
}));

vi.mock("./functions.js", async (original) => ({
  ...(await original<typeof FunctionsModule>()),
  triggerEditorSnapshot: state.load,
}));

vi.mock("./save-trigger.js", () => ({
  useSaveTrigger: (_slug: string, outcome: NonNullable<(typeof state)["save"]>) => {
    state.save = outcome;
    return { isPending: false, data: undefined, mutate: () => {} };
  },
}));

vi.mock("../projects/context.js", async (original) => ({
  ...(await original<typeof ProjectsContextModule>()),
  useRouteTenant: () => ({ account: { id: "fixture" }, organization: { slug: "acme" } }),
}));

vi.mock("../queries/index.js", async (original) => ({
  ...(await original<typeof QueriesModule>()),
  useSnapshotQuery: (options: NonNullable<(typeof state)["options"]>) => {
    state.options = options;
    const refetch = () => {};
    const refuse = state.refuse;
    if (state.refusal !== null)
      return { status: "error", data: undefined, error: state.refusal, refetch, refuse };
    return {
      status: "success",
      data: {
        canManage: true,
        triggers: [{ id: "t1", name: "Secret trigger", yaml: "name: secret-yaml" }],
      },
      error: null,
      refetch,
      refuse,
      isFetching: false,
      refreshFailure: null,
    };
  },
}));

describe("trigger editor after the server refuses to authorize it again", () => {
  const root = RootRoute.options.component;
  const shell = ShellRoute.options.component;

  beforeEach(() => {
    RootRoute.options.component = Outlet;
    ShellRoute.options.component = Outlet;
    state.options = undefined;
    state.refusal = null;
    state.refuse.mockClear();
    state.save = undefined;
  });
  afterEach(() => {
    if (root === undefined) delete RootRoute.options.component;
    else RootRoute.options.component = root;
    if (shell === undefined) delete ShellRoute.options.component;
    else ShellRoute.options.component = shell;
  });

  async function render() {
    const { router, queryClient } = await loadRoute("/o/acme/triggers/t1/edit");
    return renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  }

  it("shows the refusal in place of the form", async () => {
    state.refusal = REFUSAL;
    const html = await render();
    assert.match(html, /Triggers unavailable/u);
    assert.ok(html.includes("You can&#x27;t edit triggers in this organization."));
    assert.doesNotMatch(html, /trigger-editor-form|Secret trigger|secret-yaml|Save changes/u);
  });

  it("asks the server again on every visit and does not retry a refusal", async () => {
    await render();
    const { options } = state;
    assert.ok(options !== undefined);
    assert.deepEqual(options.queryKey, ["triggers", "acme", "editor", "t1"]);
    assert.equal(options.gcTime, 0);
    assert.equal(options.withholdAfterRefusal, true);
    assert.equal(options.retry?.(0, REFUSAL), false);
    assert.equal(options.retry?.(0, null), true);
    assert.equal(options.retry?.(2, null), false);
  });

  it("gives a refused save the editor's own way to withhold its content", async () => {
    await render();
    state.save?.refuse("No.");
    assert.deepEqual(state.refuse.mock.calls, [["No."]]);
  });

  it("hands the abort signal to the editor read so leaving a visit cancels it", async () => {
    await render();
    const { signal } = new AbortController();
    state.options?.queryFn({ signal });
    assert.deepEqual(state.load.mock.calls, [
      [{ data: { organizationSlug: "acme", triggerId: "t1" }, signal }],
    ]);
  });
});
