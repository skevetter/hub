import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { loadRoute } from "../test-utils/load-route.js";

async function firstPaint(path: string): Promise<string> {
  const { router, queryClient } = await loadRoute(path);
  return renderToString(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe("first paint before the account is known", () => {
  it("draws the dashboard frame with the page's name for a dashboard URL", async () => {
    const html = await firstPaint("/o/acme/home");
    expect(html).toContain('aria-label="Loading Paseo Hub"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("Setup");
    expect(html).toContain('aria-label="Loading overview"');
  });

  it("claims nothing about the organization or the person", async () => {
    const html = await firstPaint("/o/acme/triggers");
    expect(html).not.toContain("acme");
    expect(html).not.toContain("Acme");
    expect(html).not.toContain("Sign in");
    expect(html).not.toContain("Sign out");
    expect(html).not.toContain("@");
  });

  it("names only the rail rows every member sees", async () => {
    const html = await firstPaint("/o/acme/home");
    for (const label of ["Home", "Activity", "Triggers", "Daemons", "Connections", "Settings"]) {
      expect(html).toContain(`<span>${label}</span>`);
    }
    for (const label of ["Sessions", "Profiles", "Operator", "Billing", "Team"]) {
      expect(html).not.toContain(label);
    }
  });

  it("keeps the frame's toggle out of the tab order", async () => {
    const html = await firstPaint("/o/acme/home");
    expect(html).toMatch(/<header[^>]*inert=""/u);
  });

  it("names the page it is for, whichever page that is", async () => {
    const html = await firstPaint("/o/acme/activity");
    expect(html).toContain(">Activity<");
  });

  it("holds the neutral entry for a URL that is not a dashboard page", async () => {
    const html = await firstPaint("/");
    expect(html).toContain('aria-label="Loading Paseo Hub"');
    expect(html).not.toContain("Setup");
  });

  it("holds the neutral entry for an invitation link", async () => {
    const html = await firstPaint("/o/acme/home?invitation=token");
    expect(html).not.toContain("Setup");
  });
});
