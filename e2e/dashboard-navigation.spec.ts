import { expect } from "@playwright/test";
import { test } from "./app.js";
import { projectApp } from "./helpers/projects/index.js";

const SHOTS = "e2e/screenshots/dashboard-navigation";

const owner = {
  name: "Alice",
  email: "alice-navigation@example.com",
  password: "alice-navigation-password",
};

test("redirects only a reachable organization index to Home", async ({ hub, page }) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await expect(page).toHaveURL(/\/o\/[^/]+\/home$/u);
  const home = page.url();
  await page.goto(home.replace(/\/home$/u, ""));
  await expect(page).toHaveURL(home);
  await expect(page.getByRole("heading", { name: "Home", level: 1 })).toBeVisible();

  const reads = new Map<string, number>();
  page.on("request", (request) => {
    if (!request.url().includes("/_serverFn/")) return;
    reads.set(request.url(), (reads.get(request.url()) ?? 0) + 1);
  });
  await page.goto(new URL("/o/unknown", page.url()).href);
  await expect(page.getByRole("alert")).toContainText("Organization unavailable");
  await expect(page).toHaveURL(/\/o\/unknown$/u);
  // The signed-in organization is not where this URL points, so no crumb claims it is.
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toHaveCount(0);
  // The answer is final, so no read is asked a second time before it shows.
  expect(Math.max(...reads.values())).toBe(1);
});

/** Projects are a runtime compatibility detail, not a concept in the hosted product navigation. */
test("keeps every daily surface at organization scope", async ({ hub, page }) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");

  const organizationNav = page.getByRole("navigation", { name: "Organization", exact: true });
  const organizationSwitcher = page.getByRole("button", { name: "Organization" });
  await expect(organizationNav.getByRole("link")).toHaveText([
    "Home",
    "Activity",
    "Triggers",
    "Daemons",
    "Connections",
    "Settings",
  ]);
  await expect(organizationNav.getByText("Setup", { exact: true })).toBeVisible();
  await expect(organizationNav.getByRole("link", { name: "Home" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByRole("navigation", { name: "Project", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Project", exact: true })).toHaveCount(0);
  await expect(organizationSwitcher).toContainText("Acme");
  await expect(page.getByRole("heading", { name: "Home", level: 1 })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/01-organization-scope.png`, fullPage: true });
});

test("names the tab for each page it opens without a reload", async ({ hub, page }) => {
  const app = projectApp(page);
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await expect(page).toHaveTitle("Home - Paseo Hub");
  await page.evaluate(() => {
    document.documentElement.dataset["clientNavigation"] = "kept";
  });

  for (const section of ["Triggers", "Daemons", "Activity"] as const) {
    await app.navigation.openOrganizationSection(section);
    await expect(page).toHaveTitle(`${section} - Paseo Hub`);
  }
  // A full page load would have dropped the marker, so each title came from client navigation.
  await expect(page.locator("html")).toHaveAttribute("data-client-navigation", "kept");
});

test("groups organization administration under one Settings entry", async ({ hub, page }) => {
  const app = projectApp(page);
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");

  const settingsNav = page.getByRole("navigation", { name: "Organization settings" });

  await test.step("Settings lands on Team and shows the sections it owns", async () => {
    await app.navigation.openOrganizationSection("Settings");
    await expect(page).toHaveURL(/\/o\/[^/]+\/settings\/team$/u);
    // Billing is absent: this instance is not billing-configured.
    await expect(settingsNav.getByRole("link")).toHaveText([
      "Team",
      "Alerts",
      "API keys",
      "Stored keys",
      "Usage",
      "Profile",
    ]);
    await expect(page.getByRole("heading", { name: "Team", exact: true, level: 1 })).toBeVisible();
    await app.navigation.expectBreadcrumb("Acme", "Settings", "Team");
    await page.screenshot({ path: `${SHOTS}/03-settings-team.png`, fullPage: true });
  });

  await test.step("Usage is a settings section, not a top-level destination", async () => {
    await expect(
      page
        .getByRole("navigation", { name: "Organization", exact: true })
        .getByRole("link", { name: "Usage" }),
    ).toHaveCount(0);
    await app.navigation.openOrganizationSettings("Usage");
    await expect(page).toHaveURL(/\/o\/[^/]+\/settings\/usage$/u);
    await expect(page.getByRole("heading", { name: "Usage", exact: true, level: 1 })).toBeVisible();
    // Settings stays lit while any section beneath it is open.
    await expect(
      page
        .getByRole("navigation", { name: "Organization", exact: true })
        .getByRole("link", { name: "Settings" }),
    ).toHaveAttribute("aria-current", "page");
    await page.screenshot({ path: `${SHOTS}/04-settings-usage.png`, fullPage: true });
  });
});

test("operators enter instance settings without leaving the organization shell", async ({
  hub,
  page,
}) => {
  const { navigation } = projectApp(page);
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await expect(page).toHaveURL(/\/o\/[^/]+\/home$/u);
  const home = page.url();
  await hub.grantOperator("owner");

  await navigation.openInstanceSection("Operator");
  await expect(page).toHaveURL(new URL("settings/instance/operator", home).href);
  await navigation.expectBreadcrumb("Acme", "Settings", "Instance", "Operator");
  await expect(
    page.getByRole("navigation", { name: "Instance settings" }).getByRole("link"),
  ).toHaveText(["Apps", "Operator"]);
  await expect(page.getByRole("combobox", { name: "Manage organization" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Organization" })).toContainText("Acme");
  await page.screenshot({ path: `${SHOTS}/07-instance-scope.png`, fullPage: true });

  await page.goto(new URL("/apps", page.url()).href);
  await expect(page).toHaveURL(new URL("settings/instance/apps", home).href);
  await expect(page.getByRole("heading", { name: "Apps", level: 1 })).toBeVisible();
  await navigation.leaveInstance();
  await expect(page.getByRole("heading", { name: "Home", level: 1 })).toBeVisible();
});

test("links every breadcrumb but the current page up the chain", async ({ hub, page }) => {
  const { navigation } = projectApp(page);
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await expect(page).toHaveURL(/\/o\/[^/]+\/home$/u);
  const home = page.url();
  await hub.grantOperator("owner");
  await navigation.openInstanceSection("Operator");
  const trail = page.getByRole("navigation", { name: "Breadcrumb" });

  await test.step("every item above the page is a link and the page is plain text", async () => {
    await expect(trail.getByRole("link")).toHaveText(["Acme", "Settings", "Instance"]);
    await expect(trail.getByRole("link", { name: "Acme" })).toHaveAttribute(
      "href",
      new URL("home", home).pathname,
    );
    await expect(trail.getByRole("link", { name: "Settings" })).toHaveAttribute(
      "href",
      new URL("settings", home).pathname,
    );
    await expect(trail.locator('[aria-current="page"]')).toHaveText("Operator");
    await expect(trail.getByRole("link", { name: "Operator" })).toHaveCount(0);
  });

  await test.step("a crumb opens the section it names", async () => {
    await trail.getByRole("link", { name: "Settings" }).click();
    await expect(page).toHaveURL(new URL("settings/team", home).href);
    await expect(trail.locator('[aria-current="page"]')).toHaveText("Team");
    await trail.getByRole("link", { name: "Acme" }).click();
    await expect(page).toHaveURL(home);
    await expect(page.getByRole("heading", { name: "Home", level: 1 })).toBeVisible();
  });

  await test.step("the phone header links the organization and the parent", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await navigation.openMobileOrganizationSection("Settings");
    await expect(trail.getByRole("link")).toHaveText(["Acme", "Settings"]);
    await expect(trail.locator('[aria-current="page"]')).toHaveText("Team");
    await trail.getByRole("link", { name: "Acme" }).click();
    await expect(page).toHaveURL(home);
  });
});
