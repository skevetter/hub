import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as ReactStart from "@tanstack/react-start";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type * as Queries from "../../queries/index.js";
import type { BillingOverviewView, PublicBillingPlan } from "../../server/runtime.js";
import { BillingPanel } from "./panel.js";

const state = vi.hoisted(() => ({ overview: {} }));

vi.mock("@tanstack/react-start", async (original) => ({
  ...(await original<typeof ReactStart>()),
  useServerFn: (fn: unknown) => fn,
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/usage">{children}</a>,
}));
vi.mock("../../projects/context.js", () => ({
  useRouteTenant: () => ({
    account: { id: "account" },
    organization: { id: "org", slug: "orbit" },
  }),
}));
vi.mock("../../entitlements/ui/index.js", () => ({ useExecutionMeter: () => undefined }));
vi.mock("../../queries/index.js", async (original) => ({
  ...(await original<typeof Queries>()),
  useSnapshotQuery: () => ({ status: "success", data: state.overview }),
}));

function plan(slug: string, name: string, amount: number): PublicBillingPlan {
  return {
    slug,
    name,
    billing: { model: "per_unit", unit: { key: "seat", label: "seat" } },
    included: { seats: null, executionsPerMonth: null },
    features: [],
    prices: [
      { interval: "monthly", intervalCount: 1, unitAmount: amount, currency: "usd", tooltip: null },
    ],
  };
}

function renderBilling(overview: BillingOverviewView) {
  state.overview = overview;
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <BillingPanel openPlans={false} />
    </QueryClientProvider>,
  );
}

const plans = [plan("free", "Free", 0), plan("pro", "Pro", 1500)];
const canceled: BillingOverviewView = {
  organization: { name: "Orbit", slug: "orbit" },
  canManage: true,
  plans,
  subscription: {
    planSlug: "free",
    planName: "Free",
    status: null,
    cancelAtPeriodEnd: false,
    currentPeriodEnd: null,
    manageable: false,
  },
};
const pastDue: BillingOverviewView = {
  ...canceled,
  subscription: {
    planSlug: "pro",
    planName: "Pro",
    status: "past_due",
    cancelAtPeriodEnd: false,
    currentPeriodEnd: "2026-10-01T00:00:00.000Z",
    manageable: true,
  },
};

it("renders the canceled subscription as Free and offers an owner an upgrade", () => {
  const html = renderBilling(canceled);
  expect(html).toContain(">Free</p>");
  expect(html).toContain(">Upgrade</button>");
  expect(html).not.toMatch(/Canceled|Past due|Manage billing|Subscribe|Renews on/u);
});

it("offers a past due owner the billing portal", () => {
  const html = renderBilling(pastDue);
  expect(html).toContain(">Pro</p>");
  expect(html).toContain("Past due");
  expect(html).toContain(">Manage billing</button>");
  expect(html).toContain(
    "Payment failed. Update your payment method in Manage billing to keep Pro.",
  );
  expect(html).not.toContain("Renews on");
  expect(html).not.toMatch(/>Upgrade<\/button>|>Subscribe<\/button>|>Change plan<\/button>/u);
});

it.each([canceled, pastDue])("shows the plan without billing actions to a member", (overview) => {
  const html = renderBilling({ ...overview, canManage: false });
  expect(html).toContain(`>${overview.subscription.planName}</p>`);
  if (overview.subscription.status === "past_due") {
    expect(html).toContain("Past due");
    expect(html).toContain("Payment failed. An owner needs to update the payment method.");
    expect(html).not.toMatch(/Renews on|Manage billing|Update your payment method/u);
  }
  expect(html).not.toMatch(
    /Manage billing|>Upgrade<\/button>|>Subscribe<\/button>|>Change plan<\/button>/u,
  );
});
