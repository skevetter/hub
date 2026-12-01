import { expect } from "@playwright/test";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

test("keeps manual Slack filters usable without discovery scopes", async ({ hub, page }) => {
  await hub.signUpAs("owner", {
    name: "Picker Owner",
    email: "picker-owner@example.com",
    password: "picker-owner-password",
  });
  await hub.createOrganization("owner", "Acme");
  await hub.seedSlackConnection("owner", "company-slack", "Acme Slack");
  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await triggers.startNew();
  await page.getByRole("combobox", { name: "When this happens" }).click();
  await page.getByRole("option", { name: /slack\.mention/u }).click();
  await expect(
    page.getByText("Slack hasn't granted access to list channels.", { exact: false }),
  ).toBeVisible();
  await page.getByLabel("Workspace", { exact: true }).fill("T123");
  await page.getByLabel("Channels", { exact: true }).fill("C123");
  await expect(page.getByLabel("Workspace", { exact: true })).toHaveValue("T123");
  await expect(page.getByLabel("Channels", { exact: true })).toHaveValue("C123");
  await expect(page.getByRole("combobox", { name: "Add channel" })).toBeDisabled();
});
