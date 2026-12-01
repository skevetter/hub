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

function installProbe() {
  const content = document.querySelector("[role=dialog]");
  if (content === null) return;
  const snap = (label: string) => {
    const bottom = document.activeElement?.getBoundingClientRect().bottom;
    const row = [
      label,
      Math.round(performance.now()),
      content.scrollTop,
      content.getBoundingClientRect().height,
      content.clientHeight,
      innerHeight,
      getComputedStyle(content).transform,
      bottom,
    ];
    sessionStorage.setItem(
      "probe",
      `${sessionStorage.getItem("probe") ?? ""}${JSON.stringify(row)}`,
    );
  };
  sessionStorage.removeItem("probe");
  snap("start");
  document.addEventListener("focusin", () => {
    snap("focusin");
    setTimeout(() => snap("t100"), 100);
    setTimeout(() => snap("t400"), 400);
  });
  content.addEventListener("scroll", () => snap("scroll"));
}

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
    await page.evaluate(installProbe);
    await page.keyboard.press("Tab");
    await expect(subscribe).toBeFocused();
    await page.waitForTimeout(600);
    expect(await page.evaluate(() => sessionStorage.getItem("probe")), "probe").toBe("x");
    await expect(subscribe).toBeInViewport({ ratio: 1 });
  });
});
