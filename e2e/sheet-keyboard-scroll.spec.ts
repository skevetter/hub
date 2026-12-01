import { expect, type Page } from "@playwright/test";
import { test } from "./app.js";

const owner = {
  name: "Sheet Owner",
  email: "sheet-owner@example.com",
  password: "sheet-owner-password",
};

const VIEWPORT = { width: 360, height: 200 };

async function focused(page: Page) {
  return page.evaluate(() => {
    const element = document.activeElement;
    if (element === null) return null;
    const box = element.getBoundingClientRect();
    return {
      name: element.getAttribute("aria-label") ?? element.textContent?.trim().slice(0, 40) ?? "",
      inSheet: element.closest("[role=dialog]") !== null,
      top: Math.round(box.top),
      bottom: Math.round(box.bottom),
    };
  });
}

async function expectFocusOnScreen(page: Page, key: string) {
  await page.keyboard.press(key);
  const where = await focused(page);
  expect(where, key).not.toBeNull();
  expect(where?.inSheet, `${key} stays in the sheet`).toBe(true);
  expect(where?.top, `${where?.name} top after ${key}`).toBeGreaterThanOrEqual(0);
  expect(where?.bottom, `${where?.name} bottom after ${key}`).toBeLessThanOrEqual(VIEWPORT.height);
}

test("keyboard focus in the More sheet stays on screen on a short phone, including at the wrap", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await page.setViewportSize(VIEWPORT);
  await page
    .getByRole("navigation", { name: "Quick navigation" })
    .getByRole("button", { name: "More" })
    .click();
  const sheet = page.getByRole("dialog", { name: "More", exact: true });
  await expect(sheet).toBeVisible();
  // The sheet slides in from the bottom; Tab before it settles measures a moving box.
  await expect
    .poll(async () => {
      const box = await sheet.boundingBox();
      return box === null ? 0 : Math.round(box.y + box.height);
    })
    .toBe(VIEWPORT.height);
  const overflow = await sheet.evaluate((element) => element.scrollHeight - element.clientHeight);
  expect(overflow, "the sheet has to scroll for this to prove anything").toBeGreaterThan(0);
  const stops = await sheet.locator("a, button, [tabindex]:not([tabindex='-1'])").count();
  expect(stops).toBeGreaterThan(4);

  await test.step("Tab through every stop and past the wrap", async () => {
    for (let index = 0; index < stops + 2; index += 1) await expectFocusOnScreen(page, "Tab");
  });
  await test.step("Shift+Tab through every stop and past the wrap", async () => {
    for (let index = 0; index < stops + 2; index += 1) await expectFocusOnScreen(page, "Shift+Tab");
  });
});
