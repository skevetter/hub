import type { Locator, Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "./app.js";

// Throwaway probe for breadcrumb focus rings, crumb heights and the Billing picker at 320 px. Never merged.
const OUT = process.env["GAP_SHOTS_DIR"] ?? "/tmp/hub-ui/gap";
const label = "x";
const owner = { name: "Probe", email: "probe@example.com", password: "probe-owner-password" };

test.use({ billing: true });

async function isFocused(target: Locator) {
  return target.evaluate((element) => element === document.activeElement);
}

async function tabUntilFocused(page: Page, target: Locator, limit: number) {
  for (let press = 0; press < limit; press += 1) {
    if (await isFocused(target)) return true;
    await page.keyboard.press("Tab");
  }
  return isFocused(target);
}

async function probeCrumb(page: Page, link: Locator, width: number, index: number) {
  const name = (await link.innerText()).trim();
  const focused = await tabUntilFocused(page, link, 40);
  const data = await link.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      top: box.top,
      bottom: box.bottom,
      left: box.left,
      right: box.right,
      height: box.height,
      outline: [style.outlineStyle, style.outlineWidth, style.outlineOffset],
    };
  });
  const shot = join(OUT, `${label}-crumb-${width}-${index}.png`);
  await page.screenshot({ path: shot, clip: { x: 0, y: 0, width, height: 72 } });
  return { width, index, name, focused, ...data };
}

async function probeCrumbs(page: Page) {
  const links = page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link");
  await links.first().waitFor();
  const found = [];
  for (const [width, height] of [
    [320, 640],
    [1280, 800],
  ] as const) {
    await page.setViewportSize({ width, height });
    const count = await links.count();
    for (let index = 0; index < count; index += 1) {
      found.push(await probeCrumb(page, links.nth(index), width, index));
    }
  }
  return found;
}

async function describeFocus(page: Page, step: string) {
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  await page.waitForTimeout(300);
  return page.evaluate((tag) => {
    const element = document.activeElement;
    const dialog = document.querySelector("[role=dialog]");
    if (element === null || dialog === null) return { step: tag };
    const box = element.getBoundingClientRect();
    return {
      step: tag,
      name: element.getAttribute("aria-label") ?? (element.textContent ?? "").trim().slice(0, 40),
      top: box.top,
      bottom: box.bottom,
      inView: box.top >= 0 && box.bottom <= innerHeight,
      dialogScrollTop: dialog.scrollTop,
      dialogClient: dialog.clientHeight,
      dialogScrollHeight: dialog.scrollHeight,
    };
  }, step);
}

async function probePicker(page: Page, base: string) {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(base + "/settings/billing?plans=true");
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  await dialog.getByRole("button", { name: "Subscribe to Pro" }).waitFor();
  const steps = [await describeFocus(page, "open")];
  for (let press = 1; press <= 4; press += 1) {
    await page.keyboard.press("Tab");
    steps.push(await describeFocus(page, `tab-${press}`));
  }
  await page.keyboard.press("Shift+Tab");
  steps.push(await describeFocus(page, "shift-tab"));
  await page.screenshot({ path: join(OUT, `${label}-picker-320.png`) });
  return { viewport: page.viewportSize(), steps };
}

test("breadcrumb rings and heights, then the Billing picker at 320 px", async ({ hub, page }) => {
  await mkdir(OUT, { recursive: true });
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const base = new URL(/\/o\/[^/]+/u.exec(page.url())?.[0] ?? "/", page.url()).toString();
  await page.goto(base + "/settings/team");
  const crumbs = await probeCrumbs(page);
  const picker = await probePicker(page, base);
  await writeFile(
    join(OUT, `${label}-report.json`),
    JSON.stringify({ label, crumbs, picker }, null, 2),
  );
});
