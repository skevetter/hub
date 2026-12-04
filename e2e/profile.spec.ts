import { expect } from "@playwright/test";
import { test } from "./app.js";

const TOAST_MS = 9000;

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

test("holds a toast that a pointer enters from an element still on the page", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await page
    .getByRole("navigation", { name: "Organization", exact: true })
    .getByRole("link", { name: "Settings" })
    .click();
  await page
    .getByRole("navigation", { name: "Organization settings" })
    .getByRole("link", { name: "Profile" })
    .click();
  const name = page.getByLabel("Name", { exact: true });
  await expect(name).toHaveValue("Alice");
  await name.fill("Alice Liddell");
  await page.clock.install();
  await name.press("Enter");

  const toast = page.getByRole("log", { name: "Notifications" }).locator('[data-slot="toast"]');
  await expect(toast).toContainText("Name saved");
  // A toast that opens under a resting pointer gets a mouseover from the element beneath it and
  // no matching mouseout, which React does not turn into an enter.
  await toast.evaluate((node) => {
    node.dispatchEvent(
      new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }),
    );
  });
  await page.clock.fastForward(TOAST_MS);
  await expect(toast).toBeVisible();
  await toast.evaluate((node) => {
    node.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
  });
  await page.clock.fastForward(TOAST_MS);
  await expect(toast).toHaveCount(0);
});

test("a member changes their own password from the Profile tab", async ({ hub, page }) => {
  const account = {
    name: "Pat",
    email: "pat-password@example.com",
    password: "pat-profile-password",
  };
  const replacement = "pat-replacement-password";
  await hub.signUpAs("pat", account);
  await hub.createOrganization("pat", "Acme");
  await page
    .getByRole("navigation", { name: "Organization", exact: true })
    .getByRole("link", { name: "Settings" })
    .click();
  await page
    .getByRole("navigation", { name: "Organization settings" })
    .getByRole("link", { name: "Profile" })
    .click();

  const form = page.getByRole("form", { name: "Change password" });
  const submit = form.getByRole("button", { name: "Change password" });
  await form.getByLabel("Current password").fill(account.password);
  await form.getByLabel("New password", { exact: true }).fill(replacement);
  await form.getByLabel("Confirm new password").fill("something-else-entirely");
  await submit.click();
  await expect(form.getByText("New passwords do not match.")).toBeVisible();

  await form.getByLabel("Current password").fill("not-the-current-password");
  await form.getByLabel("Confirm new password").fill(replacement);
  await submit.click();
  await expect(form.getByRole("alert")).toContainText("The current password is incorrect.");

  await form.getByLabel("Current password").fill(account.password);
  await submit.click();
  await expect(page.getByText("Password changed")).toBeVisible();
  await expect(form.getByLabel("Current password")).toHaveValue("");

  await page.reload();
  await expect(page.getByRole("heading", { name: "Profile", level: 1 })).toBeVisible();

  await hub.signOut("pat");
  const signIn = page.getByRole("form", { name: "Sign in" });
  await signIn.getByLabel("Email").fill(account.email);
  await signIn.getByLabel("Password").fill(replacement);
  await signIn.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Choose an organization" })).toBeVisible();
});
