import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./app.js";

const WIDTH = 360;
// 200 is shorter than the sheet's header and footer together; 320 leaves the list a little room.
const HEIGHTS = [200, 320];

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

async function openMoreSheet(page: Page, height: number) {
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
    .toBe(height);
  // When there is no room the whole sheet scrolls; the list keeps its full height instead of
  // collapsing into a scroller of its own.
  const list = sheet.locator("[data-slot=sidebar-content]");
  const listBox = await list.evaluate((element) => ({
    shown: element.clientHeight,
    content: element.scrollHeight,
  }));
  expect(listBox.shown, "the list is not squeezed").toBeGreaterThanOrEqual(listBox.content);
  const overflow = await sheet.evaluate((element) => element.scrollHeight - element.clientHeight);
  expect(overflow, "the sheet has to scroll for this to prove anything").toBeGreaterThan(0);
  return sheet;
}

async function expectKeyboardCycle(page: Page, sheet: Locator) {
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
}

// Desktop Chromium at a phone-sized window: this does not cover touch, mobile browser chrome or a
// reduced visual viewport.
for (const height of HEIGHTS) {
  test(`keyboard focus in the More sheet stays on screen at ${String(height)} px high, including at the wrap`, async ({
    hub,
    page,
  }) => {
    await hub.signUpAs("owner", {
      name: "Sheet Owner",
      email: `sheet-owner-${String(height)}@example.com`,
      password: "sheet-owner-password",
    });
    await hub.createOrganization("owner", "Acme");
    await page.setViewportSize({ width: WIDTH, height });
    const sheet = await openMoreSheet(page, height);
    await expectKeyboardCycle(page, sheet);
  });
}
