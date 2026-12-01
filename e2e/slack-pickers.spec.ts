import { expect, type Page } from "@playwright/test";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

function isPickerRequest(url: URL): boolean {
  return (
    url.pathname.startsWith("/_serverFn/") &&
    url.searchParams.get("payload")?.includes('"connectionId"') === true
  );
}

async function holdNextPickerResponse(page: Page): Promise<() => void> {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    isPickerRequest,
    async (route) => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  return release;
}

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

test("ignores a late Slack picker response after switching connections", async ({ hub, page }) => {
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

  const release = await holdNextPickerResponse(page);
  const connection = page.getByRole("combobox", { name: "Connection", exact: true });
  const workspace = page.getByRole("combobox", { name: "Choose workspace" });
  try {
    await connection.click();
    const [first] = await Promise.all([
      page.waitForRequest((request) => isPickerRequest(new URL(request.url()))),
      page.locator('[role="option"][data-value="company-slack"]').click(),
    ]);
    await expect(page.getByText("Loading Slack choices...")).toBeVisible();
    await connection.click();
    await page.locator('[role="option"][data-value="other-slack"]').click();
    await expect(workspace).toBeEnabled();

    const late = page.waitForEvent("requestfinished", (request) => request === first);
    release();
    await late;

    await workspace.click();
    await expect(page.getByRole("option", { name: "Other Slack", exact: true })).toBeVisible();
    await expect(page.getByRole("option", { name: "Acme Slack", exact: true })).toHaveCount(0);
  } finally {
    release();
  }
});
