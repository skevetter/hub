import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./app.js";
import type { PaseoHub } from "./helpers/hub.js";
import { holdPageData } from "./helpers/pending-navigation.js";

const owner = {
  name: "Alice",
  email: "alice-first-paint@example.com",
  password: "alice-first-paint-password",
};

const viewports = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "phone", width: 320, height: 700 },
];

for (const { name, width, height } of viewports) {
  test(`paints the shell frame before the account is known and moves nothing when it arrives on ${name}`, async ({
    hub,
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await openHome(hub, page);
    const data = await holdPageData(page);
    let before: Awaited<ReturnType<typeof boxes>>;
    try {
      await page.reload();
      before = await expectFrame(page);
    } finally {
      await data.release();
    }
    await expect(page.getByRole("main", { name: "Loading Paseo Hub", exact: true })).toBeHidden();
    await expect(page.getByRole("group", { name: "Loading overview" })).toBeHidden();
    await expect(page.getByRole("heading", { name: "Home", level: 1 })).toBeVisible();
    expect(await boxes(page)).toEqual(before);
  });
}

async function expectFrame(page: Page) {
  const frame = page.getByRole("main", { name: "Loading Paseo Hub", exact: true });
  await expect(frame).toBeVisible();
  await expect(page.locator("header:visible").first()).toContainText("Home");
  await expect(page.getByText("Acme")).toHaveCount(0);
  await expect(page.getByText(owner.email)).toHaveCount(0);
  await expect(page.getByText("Sign in to Paseo Hub")).toHaveCount(0);
  await expect(frame.getByRole("group", { name: "Loading overview" })).toBeVisible();
  return boxes(page);
}

async function boxes(page: Page) {
  return {
    header: await rounded(page.locator("header:visible").first()),
    title: await rounded(page.getByRole("heading", { name: "Home", level: 1 })),
    rail: await rounded(page.locator('[data-slot="sidebar-container"]:visible')),
  };
}

async function rounded(target: Locator) {
  if ((await target.count()) === 0) return null;
  const box = await target.boundingBox();
  if (box === null) return null;
  return {
    x: Math.round(box.x),
    y: Math.round(box.y),
    width: Math.round(box.width),
    height: Math.round(box.height),
  };
}

async function openHome(hub: PaseoHub, page: Page) {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await expect(page.getByRole("heading", { name: "Home", level: 1 })).toBeVisible();
}
