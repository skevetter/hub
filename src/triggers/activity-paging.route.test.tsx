import assert from "node:assert/strict";
import { QueryClientProvider } from "@tanstack/react-query";
import { Outlet, RouterProvider } from "@tanstack/react-router";
import { renderToStaticMarkup } from "react-dom/server";
import type * as ReactStart from "@tanstack/react-start";
import type * as ProjectContext from "../projects/context.js";
import type * as Functions from "./functions.js";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { respondOk } from "../contract/respond.js";
import { Route as RootRoute } from "../routes/__root.js";
import { Route as ShellRoute } from "../routes/_shell.js";
import { dashboardWithRuns } from "../test-utils/activity-dashboard.js";
import { loadRoute, type LoadedRoute } from "../test-utils/load-route.js";
import type { ActivityFilters } from "./activity-query.js";

type ActivityRequest = ActivityFilters & { limit: number; cursor?: string | undefined };

const state = vi.hoisted(() => ({
  serve: null as null | ((input: ActivityRequest) => Promise<unknown>),
  requests: [] as ActivityRequest[],
}));

vi.mock("@tanstack/react-start", async (importOriginal) => ({
  ...(await importOriginal<typeof ReactStart>()),
  useServerFn: (fn: unknown) => fn,
}));

vi.mock("../projects/context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ProjectContext>()),
  useRouteTenant: () => ({ account: { id: "account-1" }, organization: { slug: "acme" } }),
}));

vi.mock("./functions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof Functions>()),
  triggerActivityPage: async ({ data }: { data: ActivityRequest }) => {
    state.requests.push(data);
    return respondOk(await state.serve!(data));
  },
}));

const TOTAL = 60;

describe("activity paging through the router", () => {
  const originals = {
    root: RootRoute.options.component,
    shell: ShellRoute.options.component,
  };
  beforeEach(() => {
    RootRoute.options.component = Outlet;
    ShellRoute.options.component = Outlet;
    state.requests = [];
  });
  afterEach(() => {
    if (originals.root === undefined) delete RootRoute.options.component;
    else RootRoute.options.component = originals.root;
    if (originals.shell === undefined) delete ShellRoute.options.component;
    else ShellRoute.options.component = originals.shell;
  });

  async function setup() {
    const fixture = await dashboardWithRuns(TOTAL);
    const request = new Request("https://hub.test/o/acme/activity");
    state.serve = (input) => fixture.dashboard.activityPage(request, "acme", input);
    return { ...fixture, request };
  }

  async function open(path: string) {
    let current: LoadedRoute = await loadRoute(path);
    const render = () =>
      renderToStaticMarkup(
        <QueryClientProvider client={current.queryClient}>
          <RouterProvider router={current.router} />
        </QueryClientProvider>,
      );
    /** Requests the page the link the reader would press points to, then renders it. */
    const follow = async (label: "Newer" | "Older") => {
      const href = linkTo(render(), label);
      assert.ok(href, `${label} should be a link`);
      current = await loadRoute(href);
      return render();
    };
    return {
      get router() {
        return current.router;
      },
      render,
      follow,
    };
  }

  const linkTo = (html: string, label: string) =>
    new RegExp(`href="([^"]+)"[^>]*>${label}</a>`, "u").exec(html)?.[1]?.replaceAll("&amp;", "&");
  const runIds = (html: string) =>
    [...html.matchAll(/\/activity\/([0-9a-f-]{36})"/gu)].map((match) => match[1]);
  const summary = (html: string) => />(\d+ to \d+)</u.exec(html)?.[1];

  it("follows Older and Newer across the whole list", async () => {
    const { dashboard, request } = await setup();
    const everything = (await dashboard.activityPage(request, "acme", { limit: 100 })).activity.map(
      ({ id }) => id,
    );
    const { follow, render } = await open("/o/acme/activity?size=25");
    const first = render();
    assert.equal(summary(first), "1 to 25");
    assert.deepEqual(runIds(first), everything.slice(0, 25));
    assert.match(first, /<button[^>]*disabled[^>]*>Newer/u);

    const second = await follow("Older");
    assert.equal(summary(second), "26 to 50");
    assert.deepEqual(runIds(second), everything.slice(25, 50));

    const third = await follow("Older");
    assert.equal(summary(third), "51 to 60");
    assert.deepEqual(runIds(third), everything.slice(50));
    assert.match(third, /<button[^>]*disabled[^>]*>Older/u);

    assert.deepEqual(runIds(await follow("Newer")), everything.slice(25, 50));
    const back = await follow("Newer");
    assert.deepEqual(runIds(back), everything.slice(0, 25));
  });

  it("reaches the rows next to page two with Newer after runs were inserted", async () => {
    const { dashboard, request, addRuns } = await setup();
    const before = (await dashboard.activityPage(request, "acme", { limit: 100 })).activity.map(
      ({ id }) => id,
    );
    const page = await open("/o/acme/activity?size=25");
    const second = await page.follow("Older");
    assert.deepEqual(runIds(second), before.slice(25, 50));

    await addRuns(5);
    const newer = await page.follow("Newer");
    assert.deepEqual(runIds(newer), before.slice(0, 25));
    assert.equal(summary(newer), undefined);
    assert.match(newer, />25 runs</u);
    assert.equal(page.router.state.location.search.cursor !== undefined, true);

    const live = await page.follow("Newer");
    assert.equal(summary(live), "1 to 25");
    assert.deepEqual({ ...page.router.state.location.search }, { size: 25 });
  });

  it("shows the same rows when a page address is reloaded", async () => {
    await setup();
    const page = await open("/o/acme/activity");
    const second = await page.follow("Older");
    const reloaded = await open(page.router.state.location.href);
    assert.deepEqual(runIds(reloaded.render()), runIds(second));
    assert.equal(summary(reloaded.render()), "16 to 30");
  });

  it("drops a cursor the server could not use and returns to the live first page", async () => {
    const { dashboard, request } = await setup();
    const page = await dashboard.activityPage(request, "acme", {});
    const newest = page.activity.map(({ id }) => id);
    const unusable = [
      "not-a-cursor",
      "a".repeat(600),
      "123",
      `${page.nextCursor}!!`,
      `${page.nextCursor}=`,
    ];
    for (const cursor of unusable) {
      const { router, render } = await open(`/o/acme/activity?cursor=${cursor}`);
      assert.deepEqual({ ...router.state.location.search }, {}, cursor);
      assert.deepEqual(runIds(render()), newest);
      assert.equal(summary(render()), "1 to 15");
    }
  });

  it("preserves filters and size when paging and removes an incompatible cursor", async () => {
    await setup();
    const page = await open("/o/acme/activity?status=running&size=25");
    assert.equal(runIds(page.render()).length, 25);
    assert.equal(summary(await page.follow("Older")), "26 to 50");
    const { cursor } = page.router.state.location.search;
    assert.deepEqual(
      { ...page.router.state.location.search },
      { status: "running", size: 25, cursor },
    );
    const changed = await open(
      `/o/acme/activity?status=running&provider=manual&size=25&cursor=${cursor}`,
    );
    assert.equal(summary(changed.render()), "1 to 25");
    assert.deepEqual(
      { ...changed.router.state.location.search },
      { status: "running", provider: "manual", size: 25 },
    );
  });

  it("ignores a page number in the address", async () => {
    const { dashboard, request } = await setup();
    const newest = (await dashboard.activityPage(request, "acme", {})).activity.map(({ id }) => id);
    const { router, render } = await open("/o/acme/activity?page=2");
    assert.deepEqual({ ...router.state.location.search }, {});
    assert.deepEqual(runIds(render()), newest);
  });

  it("keeps the pager on screen, inert, while the next page loads", async () => {
    await setup();
    const { router, render } = await open("/o/acme/activity");
    // A server router never navigates, so the loading state a browser shows is set directly.
    router.stores.status.set("pending");
    const during = render();
    assert.match(during, /<nav[^>]*aria-busy="true"/u);
    assert.match(during, /aria-disabled="true"[^>]*>Older/u);
    assert.equal(summary(during), "1 to 15");
    router.stores.status.set("idle");
    assert.match(render(), /<nav[^>]*aria-busy="false"/u);
  });
});
