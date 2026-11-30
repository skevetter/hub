import type * as ReactStart from "@tanstack/react-start";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type * as Queries from "../../queries/index.js";
import { BillingPanel } from "./panel.js";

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
vi.mock("./functions.js", () => ({
  billingOverview: () => undefined,
  billingPortal: () => undefined,
}));
vi.mock("../../queries/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof Queries>()),
  useSnapshotQuery: () => ({
    status: "error",
    data: undefined,
    error: null,
    refetch: () => undefined,
    isFetching: false,
    refreshFailure: null,
  }),
}));

it("offers Try again when the billing read fails, never a page reload", () => {
  const html = renderToStaticMarkup(<BillingPanel openPlans={false} />);
  expect(html).toContain("Billing unavailable");
  expect(html).toContain("Try again");
  expect(html).not.toMatch(/reload the page/iu);
});
