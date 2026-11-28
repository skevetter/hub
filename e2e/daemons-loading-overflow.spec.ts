import { expect } from "@playwright/test";
import { test } from "./app.js";
import { holdPageData } from "./helpers/pending-navigation.js";
import { expectNoSidewaysScroll } from "./helpers/tap-targets.js";

const owner = {
  name: "Skeleton Owner",
  email: "skeleton-owner@example.com",
  password: "skeleton-owner-password",
};

test("the daemons loading skeleton fits a 320 px phone", async ({ hub, page }) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await expect(page.getByRole("heading", { name: "Home", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 320, height: 800 });
  await page
    .getByRole("navigation", { name: "Quick navigation" })
    .getByRole("button", { name: "More", exact: true })
    .click();
  const loading = page.getByLabel("Loading daemons", { exact: true });
  const data = await holdPageData(page);
  try {
    await page
      .getByRole("navigation", { name: "Organization", exact: true })
      .getByRole("link", { name: "Daemons", exact: true })
      .click();
    await data.requested;
    await expect(loading).toBeVisible();
    await expectNoSidewaysScroll(page);
  } finally {
    await data.release();
  }
  await expect(page.getByRole("heading", { name: "Daemons", exact: true, level: 1 })).toBeVisible();
  await expect(loading).toBeHidden();
  await expectNoSidewaysScroll(page);
});
