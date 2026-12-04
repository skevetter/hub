import { expect, type Page } from "@playwright/test";
import { test } from "./app.js";

const owner = {
  name: "Sheet Owner",
  email: "sheet-owner@example.com",
  password: "sheet-owner-password",
};

const VIEWPORT = { width: 360, height: 320 };

async function focusedName(page: Page) {
  return page.evaluate(() => {
    const element = document.activeElement;
    if (element === null || element.closest("[role=dialog]") === null) return null;
    return element.getAttribute("aria-label") ?? element.textContent?.trim().slice(0, 40) ?? "";
  });
}

// The viewport check is an intersection, so a control clipped by a scrolling ancestor fails it.
async function pressAndExpectOnScreen(page: Page, key: string): Promise<string> {
  await page.keyboard.press(key);
  const name = await focusedName(page);
  expect(name, `${key} keeps focus in the sheet`).not.toBeNull();
  await expect(page.locator(":focus"), `${name} after ${key}`).toBeInViewport({ ratio: 1 });
  return name ?? "";
}

async function openMoreSheet(page: Page) {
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
  // The navigation list gives way to the header and footer and scrolls on its own.
  const list = sheet.locator("[data-slot=sidebar-content]");
  const room = await list.evaluate((element) => element.clientHeight);
  const content = await list.evaluate((element) => element.scrollHeight);
  expect(room, "the list still has room to show something").toBeGreaterThan(40);
  expect(content, "the list has to scroll for this to prove anything").toBeGreaterThan(room);
  return sheet;
}

// Desktop Chromium at a phone-sized window: this does not cover touch, mobile browser chrome or a
// reduced visual viewport.
test("keyboard focus in the More sheet stays on screen on a short phone, including at the wrap", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await page.setViewportSize(VIEWPORT);
  const sheet = await openMoreSheet(page);
  const stops = await sheet.locator("a, button, [tabindex]:not([tabindex='-1'])").count();
  expect(stops).toBeGreaterThan(4);
  const start = await focusedName(page);
  expect(start, "opening the sheet moves focus into it").not.toBeNull();

  const forward: string[] = [];
  await test.step("Tab through every stop and wrap back to the first", async () => {
    do forward.push(await pressAndExpectOnScreen(page, "Tab"));
    while (forward.at(-1) !== start && forward.length <= stops + 1);
    expect(forward.at(-1), "Tab wraps to where focus started").toBe(start);
  });
  await test.step("Shift+Tab wraps from the first stop to the last, then walks back", async () => {
    const last = forward.at(-2);
    expect(await pressAndExpectOnScreen(page, "Shift+Tab"), "Shift+Tab wraps to the last").toBe(
      last,
    );
    for (let index = 0; index < forward.length - 2; index += 1) {
      await pressAndExpectOnScreen(page, "Shift+Tab");
    }
  });
});
