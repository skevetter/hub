import { expect } from "@playwright/test";
import { test } from "./app.js";

// A customer first meets the Free plan card. The upgrade picker must not push the page sideways
// and its paid call to action must remain reachable at phone width.

const owner = {
  name: "Nadia",
  email: "nadia-mobile-billing@example.com",
  password: "nadia-mobile-billing-password",
};

const SCREENSHOT_DIR = "e2e/screenshots/billing-mobile";

test.use({ billing: true });

test("the Free plan and its upgrade picker fit a phone", async ({ hub, page }) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");

  await test.step("the Free plan and its allowance are readable on a phone", async () => {
    await hub.expectFreePlan("owner", 0);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/01-free-plan.png`, fullPage: true });
  });

  await test.step("the plan picker fits the viewport", async () => {
    await hub.expectPlanPickerFitsPhone("owner");
    await page.screenshot({ path: `${SCREENSHOT_DIR}/02-plan-picker.png`, fullPage: true });
  });

  await test.step("Tab to Subscribe scrolls it into view on a short phone", async () => {
    await page.setViewportSize({ width: 320, height: 640 });
    const dialog = page.getByRole("dialog");
    const subscribe = dialog.getByRole("button", { name: "Subscribe to Pro" });
    await dialog.evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect(subscribe).not.toBeInViewport({ ratio: 1 });
    await dialog.getByRole("button", { name: "Close" }).focus();
    await page.keyboard.press("Tab");
    await expect(subscribe).toBeFocused();
    const measure = () =>
      page.evaluate(() => {
        const content = document.querySelector("[role=dialog]");
        const button = document.activeElement;
        const rect = (element: Element | null) => {
          const box = element?.getBoundingClientRect();
          return box === undefined ? null : [box.top, box.bottom, box.height];
        };
        return JSON.stringify({
          inner: [innerWidth, innerHeight],
          visual: [visualViewport?.width, visualViewport?.height, visualViewport?.scale],
          dialog: rect(content),
          scroll: [content?.scrollTop, content?.clientHeight, content?.scrollHeight],
          button: rect(button),
          focusVisible: button?.matches(":focus-visible"),
        });
      });
    expect(await measure(), "after Tab").toBe("x");
    await expect(subscribe).toBeInViewport({ ratio: 1 });
  });
});
