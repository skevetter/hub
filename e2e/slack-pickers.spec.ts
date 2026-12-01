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
  await hub.seedSlackConnection("owner", "other-slack", "Other Slack");
  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await triggers.startNew();
  await page.getByRole("combobox", { name: "When this happens" }).click();
  await page.locator('[role="option"][data-value="slack.mention"]').click();
  await page.getByRole("combobox", { name: "Connection", exact: true }).click();
  await page.locator('[role="option"][data-value="company-slack"]').click();
  await expect(
    page.getByText("Slack hasn't granted access to list channels.", { exact: false }),
  ).toBeVisible();
  const workspace = page.getByLabel("Workspace", { exact: true });
  const channels = page.getByLabel("Channels", { exact: true });
  await expect(workspace).toHaveValue("");
  await page.getByRole("combobox", { name: "Choose workspace" }).click();
  await page.getByRole("option", { name: "Acme Slack", exact: true }).click();
  await expect(workspace).toHaveValue(/^browser-[0-9a-f-]+$/u);
  await workspace.fill("T123");
  await channels.fill("C123");
  await page.getByRole("combobox", { name: "Connection", exact: true }).click();
  await page.locator('[role="option"][data-value="other-slack"]').click();
  await expect(page.getByRole("combobox", { name: "Choose workspace" })).toBeEnabled();
  await expect(workspace).toHaveValue("T123");
  await expect(channels).toHaveValue("C123");
  await expect(page.getByRole("combobox", { name: "Add channel" })).toBeDisabled();
});
