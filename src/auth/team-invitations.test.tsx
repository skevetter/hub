import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as ReactStart from "@tanstack/react-start";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type * as Queries from "../queries/index.js";
import { Team } from "./team.js";

const state = vi.hoisted(() => ({ role: "owner" }));

vi.mock("@tanstack/react-start", async (original) => ({
  ...(await original<typeof ReactStart>()),
  useServerFn: (fn: unknown) => fn,
}));
vi.mock("../projects/context.js", async () => {
  const { capabilitiesFor } = await import("./organization-policy.js");
  return {
    useRouteTenant: () => ({
      organization: { id: "org", slug: "orbit", name: "Orbit" },
      capabilities: capabilitiesFor(state.role === "owner" ? "owner" : "member"),
    }),
  };
});
vi.mock("../entitlements/ui/index.js", () => ({
  atLimit: () => false,
  useOrganizationLimits: () => undefined,
  LockedAction: ({ label }: { label: string }) => <button type="button">{label}</button>,
}));
vi.mock("./account-mutation.js", () => ({
  ACCOUNT_MUTATION_KEY: ["account"],
  useAccountMutationPending: () => false,
}));
vi.mock("../queries/index.js", async (original) => ({
  ...(await original<typeof Queries>()),
  useSnapshotQuery: () => ({
    status: "success",
    data: {
      members: [],
      invitations: [
        {
          id: "invite",
          email: "invitee@example.com",
          role: "admin",
          expiresAt: "2027-01-01T00:00:00.000Z",
          link: "https://example.com/invite",
        },
      ],
    },
  }),
}));
vi.mock("../components/ui/dropdown-menu.js", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => children,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

function renderTeam(role: "owner" | "member") {
  state.role = role;
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <Team />
    </QueryClientProvider>,
  );
}

it("shows a pending invitation and its menu actions to an owner", () => {
  const html = renderTeam("owner");
  expect(html).toContain("Pending invitations");
  expect(html).toContain("invitee@example.com");
  expect(html).toContain(">Admin</span>");
  expect(html).toContain("Actions for invitee@example.com");
  expect(html).toContain("Copy link");
  expect(html).toContain("Cancel invitation");
});

it("hides invitations from a member even if the snapshot contains one", () => {
  const html = renderTeam("member");
  expect(html).toContain("Members");
  expect(html).not.toContain("Pending invitations");
  expect(html).not.toContain("invitee@example.com");
  expect(html).not.toMatch(/Copy link|Cancel invitation/u);
});
