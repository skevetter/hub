import { expect } from "@playwright/test";
import { test } from "./app.js";
import { holdPageData } from "./helpers/pending-navigation.js";
import { expectNoSidewaysScroll } from "./helpers/tap-targets.js";

const owner = {
  name: "Skeleton Owner",
  email: "skeleton-owner@example.com",
  password: "skeleton-owner-password",
};

const SECTIONS = ["Activity", "Triggers", "Daemons", "Connections", "Settings"] as const;

test("a section waiting for its data fits a 320 px phone", async ({ hub, page }) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await expect(page.getByRole("heading", { name: "Home", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 320, height: 800 });
  const busy = page.locator('[aria-busy="true"]');

  for (const section of SECTIONS) {
    await test.step(`pending ${section}`, async () => {
      await page
        .getByRole("navigation", { name: "Quick navigation" })
        .getByRole("button", { name: "More", exact: true })
        .click();
      const data = await holdPageData(page);
      try {
        await page
          .getByRole("navigation", { name: "Organization", exact: true })
          .getByRole("link", { name: section, exact: true })
          .click();
        await data.requested;
        // Daemons always draws its device card skeleton while the data is held.
        if (section === "Daemons") await expect(busy.first()).toBeVisible();
        await expectNoSidewaysScroll(page);
      } finally {
        await data.release();
      }
      await expect(busy).toHaveCount(0);
      await expectNoSidewaysScroll(page);
    });
  }
});
