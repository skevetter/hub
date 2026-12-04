import { describe, expect, it } from "vitest";
import { loadRoute } from "../test-utils/load-route.js";
import { pageTitle } from "./page-title.js";

describe("pageTitle", () => {
  it("is the product name when no page names itself", () => {
    expect(pageTitle([])).toBe("Paseo Hub");
    expect(pageTitle([{ staticData: {} }])).toBe("Paseo Hub");
  });

  it("names the deepest page that has a name", () => {
    expect(
      pageTitle([
        { staticData: { breadcrumb: "Settings" } },
        { staticData: { breadcrumb: "Billing" } },
        { staticData: {} },
      ]),
    ).toBe("Billing - Paseo Hub");
  });
});

describe("the title of a loaded route", () => {
  it.each([
    ["/o/acme/activity", "Activity - Paseo Hub"],
    ["/o/acme/settings/billing", "Billing - Paseo Hub"],
    ["/o/acme/triggers", "Triggers - Paseo Hub"],
  ])("%s reads %s", async (path, title) => {
    const { router } = await loadRoute(path);
    const root = router.state.matches[0];
    expect(root?.meta?.find((entry) => entry !== undefined && "title" in entry)).toEqual({ title });
  });
});
