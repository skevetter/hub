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
// The Vite-built server bundle logs this warning as a JSON line, not in the pretty format.
const WARN_LEVEL = /\bWARN\b|"level":40\b/u;
const ERROR_LEVEL = /\bERROR\b|"level":50\b/u;
const testWithLifecycle = test.extend({ recordStaleTabLifecycle: true });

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

  const stale = page.waitForResponse((reply) =>
    reply.url().includes(`/_serverFn/${UNKNOWN_FUNCTION}`),
  );
  await clickOrganizationLink(page, "Daemons");
  const reply = await stale;
  expect(reply.status()).toBe(409);
  expect(reply.headers()["x-hub-stale"]).toBe("1");
  expect(reply.headers()["x-hub-build"]).toMatch(/^[A-Za-z0-9_-]{1,64}$/u);
  expect(reply.headers()["cache-control"]).toBe("no-store");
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
    expect(await page.evaluate((): unknown => Reflect.get(window, "staleTabMarker"))).toBe("kept");
  });

  await test.step("the server logged a warning, not an error", async () => {
    const staleEntries = () =>
      hub
        .primaryApplication()
        .logs()
        .replace(ANSI_COLOR, "")
        .split(/^(?=\[\d{4}-\d{2}-\d{2} |\{"level":)/mu)
        .filter((entry) => entry.includes("Stale server function call"));
    await expect.poll(() => staleEntries().length).toBeGreaterThan(0);
    for (const entry of staleEntries()) {
      expect(entry).toMatch(WARN_LEVEL);
      expect(entry).not.toMatch(ERROR_LEVEL);
      expect(entry).toContain(UNKNOWN_FUNCTION);
    }
    const logs = hub.primaryApplication().logs();
    expect(logs).not.toContain("Server function info not found");
  });

  await test.step("Reload brings the new build and the page works again", async () => {
    await page.unroute("**/_serverFn/**");
    await notice.getByRole("button", { name: "Reload", exact: true }).click();
    await expect(notice).toBeHidden();
    expect(
      await page.evaluate((): unknown => Reflect.get(window, "staleTabMarker")),
    ).toBeUndefined();
    await projectApp(page).navigation.openOrganizationSection("Daemons");
    await expect(
      page.getByRole("heading", { name: "Daemons", exact: true, level: 1 }),
    ).toBeVisible();
    await expect(notice).toBeHidden();
  });
});

testWithLifecycle(
  "a normal answer from another build also prompts for a reload",
  async ({ hub, page, staleTabLifecycle }) => {
    await openOrganization(hub, page);
    await page.route("**/_serverFn/**", async (route) => {
      const response = await (staleTabLifecycle === undefined
        ? route.fetch()
        : staleTabLifecycle.observeRouteFetch(() => route.fetch()));
      await route.fulfill({
        response,
        headers: { ...response.headers(), "x-hub-build": "newer-build" },
      });
    });

    try {
      await clickOrganizationLink(page, "Daemons");
      await expect(reloadNotice(page)).toBeVisible();
      // The call itself still worked, so the reader sees the page they asked for.
      await expect(
        page.getByRole("heading", { name: "Daemons", exact: true, level: 1 }),
      ).toBeVisible();
    } finally {
      // The page keeps polling after the assertions. The hub fixture stops the application before
      // the page closes, so a poll that reached this handler then would fail with ECONNREFUSED.
      await page.unrouteAll({ behavior: "wait" });
    }
  },
);

test("every server function reply names the build, including a refusal", async ({ hub, page }) => {
  await openOrganization(hub, page);
  const read = page.waitForResponse(
    (reply) =>
      new URL(reply.url()).pathname.startsWith("/_serverFn/") && reply.request().method() === "GET",
  );
  await clickOrganizationLink(page, "Daemons");
  const first = await read;
  expect(first.headers()["x-hub-build"]).toMatch(/^[A-Za-z0-9_-]{1,64}$/u);

  // A function that now expects another method answers 405 from inside the handler.
  const path = new URL(first.url()).pathname;
  const refusal = await page.evaluate(async (target) => {
    const reply = await fetch(target, { method: "DELETE", headers: { "x-tsr-serverFn": "true" } });
    return { status: reply.status, build: reply.headers.get("x-hub-build") };
  }, path);
  expect(refusal.status).toBe(405);
  expect(refusal.build).toBe(first.headers()["x-hub-build"]);
});

test("a cross-site call to an unknown function is still refused by the CSRF check", async ({
  hub,
  page,
}) => {
  await openOrganization(hub, page);
  const reply = await page.request.post(
    `${new URL(page.url()).origin}/_serverFn/${UNKNOWN_FUNCTION}`,
    {
      headers: {
        origin: "https://attacker.example",
        "sec-fetch-site": "cross-site",
        "x-tsr-serverFn": "true",
      },
      data: "{}",
    },
  );
  expect(reply.status()).toBe(403);
  expect(reply.headers()["x-hub-stale"]).toBeUndefined();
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
