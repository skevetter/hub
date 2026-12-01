import { expect } from "@playwright/test";
import { test } from "./app.js";

const owner = {
  name: "Alice",
  email: "alice-profile@example.com",
  password: "alice-profile-password",
};

test("a member changes their own name from the Profile tab", async ({ hub, page }) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await page
    .getByRole("navigation", { name: "Organization", exact: true })
    .getByRole("link", { name: "Settings" })
    .click();
  await expect(page).toHaveURL(/\/o\/[^/]+\/settings\/team$/u);
  await expect(page.getByRole("main").getByText("Alice", { exact: true })).toBeVisible();
  await page
    .getByRole("navigation", { name: "Organization settings" })
    .getByRole("link", { name: "Profile" })
    .click();

  await expect(page).toHaveURL(/\/o\/[^/]+\/settings\/profile$/u);
  await expect(page.getByRole("heading", { name: "Profile", level: 1 })).toBeVisible();
  const name = page.getByLabel("Name", { exact: true });
  await expect(name).toHaveValue("Alice");
  await expect(page.getByLabel("Email")).toHaveValue(owner.email);
  await expect(page.getByLabel("Email")).toHaveJSProperty("readOnly", true);

  await name.fill("   ");
  await page.getByRole("button", { name: "Save name" }).click();
  await expect(page.getByText("Enter a name.")).toBeVisible();

  await name.fill("Alice Liddell");
  await page.getByRole("button", { name: "Save name" }).click();
  await expect(page.getByText("Name saved")).toBeVisible();
  await expect(name).toHaveValue("Alice Liddell");

  const settings = page.getByRole("navigation", { name: "Organization settings" });
  await settings.getByRole("link", { name: "Team" }).click();
  await expect(page.getByRole("main").getByText("Alice Liddell")).toBeVisible();

  await page.reload();
  await settings.getByRole("link", { name: "Profile" }).click();
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Alice Liddell");
});
