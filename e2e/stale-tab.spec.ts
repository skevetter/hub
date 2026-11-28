import { expect, type Page } from "@playwright/test";
import { test } from "./app.js";
import type { PaseoHub } from "./helpers/hub.js";
import { projectApp } from "./helpers/projects/index.js";

const owner = {
  name: "Stale Owner",
  email: "stale-owner@example.com",
  password: "stale-owner-password",
};

const UNKNOWN_FUNCTION = "stale0000000000";
const ANSI_COLOR = new RegExp(String.raw`\u001b\[[0-9;]*m`, "gu");

async function openOrganization(hub: PaseoHub, page: Page) {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await expect(page.getByRole("heading", { name: "Home", exact: true })).toBeVisible();
}

/** A tab from before a deploy asks for a function id that the new server does not have. */
async function pointServerFunctionsAtAnUnknownId(page: Page) {
  await page.route("**/_serverFn/**", (route) => {
    const url = new URL(route.request().url());
    url.pathname = `/_serverFn/${UNKNOWN_FUNCTION}`;
    return route.continue({ url: url.toString() });
  });
}

function reloadNotice(page: Page) {
  return page.locator('[data-slot="reload-notice"]');
}

async function clickOrganizationLink(page: Page, name: string) {
  await page
    .getByRole("navigation", { name: "Organization", exact: true })
    .getByRole("link", { name })
    .click();
}

test("an old tab after a deploy shows a reload prompt, and the server logs a warning", async ({
  hub,
  page,
}) => {
  await openOrganization(hub, page);
  await pointServerFunctionsAtAnUnknownId(page);

  await clickOrganizationLink(page, "Daemons");
  const notice = reloadNotice(page);
  await expect(notice).toBeVisible();
  await expect(notice).toHaveAttribute("role", "alert");
  await expect(notice).toContainText("Hub was updated");

  await test.step("it never reloads by itself", async () => {
    const marker = await page.evaluate(() => {
      Object.assign(window, { staleTabMarker: "kept" });
      return "set";
    });
    expect(marker).toBe("set");
    await page.waitForTimeout(1500);
    await expect(notice).toBeVisible();
    expect(await page.evaluate(() => Reflect.get(window, "staleTabMarker"))).toBe("kept");
  });

  await test.step("the server answered 409 and logged one warning, not an error", async () => {
    const logs = hub.primaryApplication().logs().replace(ANSI_COLOR, "");
    const entries = logs
      .split(/^(?=\[\d{4}-\d{2}-\d{2} )/mu)
      .filter((entry) => entry.includes("Stale server function call"));
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry).toMatch(/\bWARN\b/u);
      expect(entry).not.toMatch(/\bERROR\b/u);
      expect(entry).toContain(UNKNOWN_FUNCTION);
    }
    expect(logs).not.toContain("Server function info not found");
  });

  await test.step("Reload brings the new build and the page works again", async () => {
    await page.unroute("**/_serverFn/**");
    await notice.getByRole("button", { name: "Reload", exact: true }).click();
    await expect(notice).toBeHidden();
    expect(await page.evaluate(() => Reflect.get(window, "staleTabMarker"))).toBeUndefined();
    await projectApp(page).navigation.openOrganizationSection("Daemons");
    await expect(
      page.getByRole("heading", { name: "Daemons", exact: true, level: 1 }),
    ).toBeVisible();
    await expect(notice).toBeHidden();
  });
});

test("a normal answer from another build also prompts for a reload", async ({ hub, page }) => {
  await openOrganization(hub, page);
  await page.route("**/_serverFn/**", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), "x-hub-build": "newer-build" },
    });
  });

  await clickOrganizationLink(page, "Daemons");
  await expect(reloadNotice(page)).toBeVisible();
  // The call itself still worked, so the reader sees the page they asked for.
  await expect(page.getByRole("heading", { name: "Daemons", exact: true, level: 1 })).toBeVisible();
});

test("the prompt fits a 320 px phone with a 44 px Reload button", async ({ hub, page }) => {
  await openOrganization(hub, page);
  await page.setViewportSize({ width: 320, height: 800 });
  await pointServerFunctionsAtAnUnknownId(page);

  await page
    .getByRole("navigation", { name: "Quick navigation" })
    .getByRole("button", { name: "More", exact: true })
    .click();
  await clickOrganizationLink(page, "Daemons");

  const notice = reloadNotice(page);
  await expect(notice).toBeVisible();
  const button = notice.getByRole("button", { name: "Reload", exact: true });
  const box = await button.boundingBox();
  expect(box?.height).toBeGreaterThanOrEqual(44);
  expect(box?.width).toBeGreaterThanOrEqual(44);
  const frame = await notice.boundingBox();
  expect(frame?.x).toBeGreaterThanOrEqual(0);
  expect((frame?.x ?? 0) + (frame?.width ?? 0)).toBeLessThanOrEqual(320);
});
