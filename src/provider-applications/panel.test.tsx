import type * as ReactStart from "@tanstack/react-start";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Route as LegacyAppsRoute } from "../routes/_shell/apps.js";
import { Route as InstanceAppsRoute } from "../routes/_shell/o/$organizationSlug/settings/instance/apps.js";

vi.mock("@tanstack/react-start", async (importOriginal) => ({
  ...(await importOriginal<typeof ReactStart>()),
  useServerFn: (fn: unknown) => fn,
}));
vi.mock("../projects/context.js", () => ({
  useRouteTenant: () => ({ organization: { id: "orbit-id", slug: "orbit" } }),
}));
vi.mock("../auth/active-account.js", () => ({
  useActiveAccount: () => ({
    isInstanceOperator: false,
    organization: { id: "acme-id", slug: "acme" },
  }),
}));
vi.mock("./functions.js", () => ({ providerApplicationsOverview: () => undefined }));
vi.mock("../queries/index.js", () => ({
  useSnapshotQuery: () => ({
    status: "success",
    data: { providers: {}, callbackOrigin: "https://hub.test" },
  }),
}));
vi.mock("./provider-section.js", () => ({
  ProviderSection: ({ organizationId }: { organizationId: string }) => (
    <button type="button" data-organization-id={organizationId}>
      Connect
    </button>
  ),
  ProviderSectionLoading: () => null,
}));

function routeComponent<T>(route: { options: { component?: T | undefined } }): T {
  const { component } = route.options;
  if (component === undefined) throw new Error("the route declares no component");
  return component;
}

it("gives provider sections the route tenant, not the default organization", async () => {
  const InstanceApps = routeComponent(InstanceAppsRoute);
  const LegacyApps = routeComponent(LegacyAppsRoute);
  for (const component of [InstanceApps, LegacyApps]) {
    if ("preload" in component && typeof component.preload === "function") {
      await component.preload();
    }
  }

  expect(renderToStaticMarkup(<InstanceApps />)).toContain('data-organization-id="orbit-id"');
});

it("tells a member on the legacy Apps address they cannot use it, with a way home and no alert", async () => {
  const LegacyApps = routeComponent(LegacyAppsRoute);
  if ("preload" in LegacyApps && typeof LegacyApps.preload === "function") {
    await LegacyApps.preload();
  }

  const html = renderToStaticMarkup(<LegacyApps />);
  expect(html).toContain("Only an instance operator can view app setup.");
  expect(html).toContain('href="/o/acme/home"');
  expect(html).not.toContain("Connect");
  expect(html).not.toContain('role="alert"');
});
