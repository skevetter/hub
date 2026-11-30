import type * as ReactStart from "@tanstack/react-start";
import type * as Queries from "../../queries/index.js";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { OperatorEntitlementsPage } from "../../operator/panel.js";
import { AppsPanel } from "../../provider-applications/panel.js";
import { OrganizationUsagePanel } from "../../usage/panel.js";

vi.mock("@tanstack/react-start", async (importOriginal) => ({
  ...(await importOriginal<typeof ReactStart>()),
  useServerFn: (fn: unknown) => fn,
}));
vi.mock("../../projects/context.js", () => ({
  useRouteTenant: () => ({
    account: { id: "account-id" },
    organization: { id: "orbit-id", slug: "orbit" },
  }),
}));
vi.mock("../../usage/functions.js", () => ({ usageSnapshot: () => undefined }));
vi.mock("../../operator/functions.js", () => ({
  operatorOrganizations: () => undefined,
  operatorSnapshot: () => undefined,
  operatorOverride: () => undefined,
}));
vi.mock("../../provider-applications/functions.js", () => ({
  providerApplicationsOverview: () => undefined,
}));
const failure = vi.hoisted(() => ({ message: null as string | null }));

vi.mock("../../queries/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof Queries>()),
  useSnapshotQuery: () => ({
    status: "error",
    data: undefined,
    error: failure.message,
    refetch: () => undefined,
    isFetching: false,
    refreshFailure: null,
  }),
}));

const panels = [
  ["usage", "Usage unavailable", <OrganizationUsagePanel key="usage" />],
  ["operator", "Operator console unavailable", <OperatorEntitlementsPage key="operator" />],
  ["apps", "Your apps couldn&#x27;t be loaded", <AppsPanel key="apps" organizationId="orbit-id" />],
] as const;

it.each(panels)(
  "%s offers Try again when its read fails, never a page reload",
  (_, title, panel) => {
    const html = renderToStaticMarkup(panel);
    expect(html).toContain(title);
    expect(html).toContain("Try again");
    expect(html).not.toMatch(/reload the page/iu);
  },
);

it("keeps the server's own message and its reference beside Try again", () => {
  failure.message =
    "Hub couldn't load your apps. Try again. If it happens again, quote reference 12345678 when reporting it.";
  try {
    const html = renderToStaticMarkup(<AppsPanel organizationId="orbit-id" />);
    expect(html).toContain("quote reference 12345678");
    expect(html).toContain("Try again");
    expect(html).not.toMatch(/reload the page/iu);
  } finally {
    failure.message = null;
  }
});
