import { mkdir } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import { test } from "./app.js";
import { holdPageData } from "./helpers/pending-navigation.js";

const shots = "/tmp/hub-ui/step2-shots";
const owner = {
  name: "Alice",
  email: "alice-route-states@example.com",
  password: "alice-route-states-password",
};

for (const width of [390, 1280]) {
  test(`route states inside the shell at ${width}px`, async ({ hub, page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    await hub.signUpAs("owner", owner);
    await hub.createOrganization("owner", "Acme");
    const home = page.url();
    const missing = home.replace(/\/home$/u, "/does-not-exist");
    await page.goto(missing);
    await expect(page.getByRole("heading", { name: "Page not found", level: 1 })).toBeVisible();
    await expectShell(page, width);
    await capture(page, "not-found", width);
    await page.getByRole("link", { name: "Go home" }).click();
    await expect(page).toHaveURL(home);
    await expectHomeLoaded(page);
    for (const nested of ["/settings/__missing__", "/activity/run/extra"]) {
      await page.goto(home.replace(/\/home$/u, nested));
      await expect(page.getByRole("heading", { name: "Page not found", level: 1 })).toBeVisible();
      await expectShell(page, width);
      await expect(page.getByRole("link", { name: "Go home" })).toHaveAttribute(
        "href",
        new URL(home).pathname,
      );
    }
    await page.goto(home.replace(/\/home$/u, "/settings/billing"));
    await expect(page.getByRole("heading", { name: "Page not found", level: 1 })).toBeVisible();
    await expectShell(page, width);
    await page.getByRole("link", { name: "Go home" }).click();
    await expectHomeLoaded(page);

    await page.route("**/_serverFn/**", (route) => route.abort());
    await page.getByRole("link", { name: "Triggers", exact: true }).first().click();
    await expect(page.getByRole("heading", { name: "Triggers", level: 1 })).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "Triggers unavailable" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Page unavailable" })).toHaveCount(0);
    await expectShell(page, width);
    await capture(page, "error", width);
    await page.unrouteAll({ behavior: "wait" });
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("No triggers", { exact: true })).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "Triggers unavailable" })).toHaveCount(
      0,
    );
  });
}

test("a failed account read on a hard load offers a retry instead of a sign-in card", async ({
  hub,
  page,
}) => {
  test.setTimeout(90_000);
  await hub.signUpAs("owner", { ...owner, email: "alice-account-retry@example.com" });
  await hub.createOrganization("owner", "Acme");
  const home = page.url();
  await page.route("**/_serverFn/**", (route) => route.abort());
  await page.goto(home);
  await expect(
    page.getByRole("heading", { name: "Paseo Hub could not load your account", level: 1 }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Sign in to Paseo Hub")).toHaveCount(0);
  const frame = page.getByRole("main", { name: "Paseo Hub", exact: true });
  await expect(frame.getByRole("button", { name: "Try again" })).toBeVisible();
  await page.unrouteAll({ behavior: "wait" });
  const retry = await holdPageData(page);
  await page.getByRole("button", { name: "Try again" }).click();
  await retry.requested;
  await expect(frame.getByRole("button", { name: "Retrying..." })).toBeDisabled();
  await expect(
    frame.getByRole("heading", { name: "Paseo Hub could not load your account", level: 1 }),
  ).toBeVisible();
  await retry.release();
  await expect(page.getByRole("heading", { name: "Home", level: 1 })).toBeVisible();
});

test("unknown signed-out paths use the root not found page", async ({ hub, page }) => {
  await page.goto(`${hub.primaryApplication().origin}/unknown-route`);
  await expect(page.getByRole("heading", { name: "Page not found", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/");
});

async function expectShell(page: Page, width: number) {
  const name = width === 390 ? "Quick navigation" : "Organization";
  await expect(page.getByRole("navigation", { name, exact: true })).toBeVisible();
}

async function capture(page: Page, state: string, width: number) {
  await mkdir(shots, { recursive: true });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    if (width === 390) {
      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(scrollWidth).toBeLessThanOrEqual(width);
    }
    await page.screenshot({ path: `${shots}/${state}-${width}-${colorScheme}.png` });
  }
}

// The frame paints a Home heading while the account is still unknown, so the heading alone does
// not say the page has loaded.
async function expectHomeLoaded(page: Page) {
  await expect(page.getByRole("heading", { name: "Home", level: 1 })).toBeVisible();
  await expect(page.getByRole("main", { name: "Loading Paseo Hub", exact: true })).toBeHidden();
}
