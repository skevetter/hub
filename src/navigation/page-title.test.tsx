import { describe, expect, it } from "vitest";
import { loadRoute } from "../test-utils/load-route.js";
import { NOT_FOUND_TITLE, pageTitle } from "./page-title.js";

describe("pageTitle", () => {
  it("is the product name when no page names itself", () => {
    expect(pageTitle([])).toBe("Paseo Hub");
    expect(pageTitle([{ status: "success", staticData: {} }])).toBe("Paseo Hub");
  });

  it("names the deepest page that has a name", () => {
    expect(
      pageTitle([
        { status: "success", staticData: { breadcrumb: "Settings" } },
        { status: "success", staticData: { breadcrumb: "Billing" } },
        { status: "success", staticData: {} },
      ]),
    ).toBe("Billing - Paseo Hub");
  });

  it("says the page was not found instead of naming the route that rejected", () => {
    expect(
      pageTitle([
        { status: "success", staticData: { breadcrumb: "Settings" } },
        { status: "notFound", staticData: { breadcrumb: "Billing" } },
      ]),
    ).toBe(NOT_FOUND_TITLE);
  });

  it("says the page was not found for a URL no route matches", () => {
    expect(
      pageTitle([
        { status: "success", _notFound: true, staticData: {} },
        { status: "success", staticData: { breadcrumb: "Settings" } },
      ]),
    ).toBe(NOT_FOUND_TITLE);
  });

  it("does not name a page whose route failed to render", () => {
    expect(
      pageTitle([
        { status: "success", staticData: { breadcrumb: "Settings" } },
        { status: "error", staticData: { breadcrumb: "Billing" } },
      ]),
    ).toBe("Settings - Paseo Hub");
  });
});

describe("the title of a loaded route", () => {
  it.each([
    ["/o/acme/activity", "Activity - Paseo Hub"],
    ["/o/acme/triggers", "Triggers - Paseo Hub"],
    ["/no/such/page", NOT_FOUND_TITLE],
  ])("%s reads %s", async (path, title) => {
    const { router } = await loadRoute(path);
    const root = router.state.matches[0];
    expect(root?.meta?.find((entry) => entry !== undefined && "title" in entry)).toEqual({ title });
  });
});
