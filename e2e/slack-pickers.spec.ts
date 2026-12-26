import { expect, type Page } from "@playwright/test";
import type { SlackPickerChoices } from "../src/triggers/slack/picker-types.js";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

async function openSlackDraft(page: Page) {
  await page.getByRole("link", { name: "New trigger" }).click();
  await expect(page).toHaveURL(/\/triggers\/new\/edit$/u);
  await expect(page.getByRole("radio", { name: "Form", exact: true })).toBeChecked();
  await expect(page.getByRole("heading", { name: "The event" })).toBeVisible();
  await openEventFilters(page);
}

/** The pickers are filters, and filters stay folded until one is set. */
async function openEventFilters(page: Page) {
  await page.getByRole("button", { name: /^Narrow which events/u }).click();
}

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

async function addChannelBySearch(page: Page, searchText: string, optionName: RegExp) {
  await page.getByRole("combobox", { name: "Add channel" }).click();
  const search = page.getByPlaceholder("Select a channel\u2026");
  await expect(search).toBeFocused();
  await search.fill(searchText);
  await expect(page.getByRole("option", { name: optionName })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await search.press("Enter");
}

const channelChoices: SlackPickerChoices = {
  workspace: { id: "T123", name: "Acme Slack" },
  channels: [
    { id: "C204", name: "support" },
    { id: "C305", name: "release" },
  ],
  availability: "available",
  publicChannels: true,
  privateChannels: true,
  partial: true,
};

async function configureSlackTrigger(triggers: OrganizationTriggers, daemon: string) {
  await triggers.configureSlackMention({
    name: "slack-picker-trigger",
    connection: "company-slack",
    daemon,
    cwd: "/workspace/acme",
    users: "U123",
    agent: "opencode/gateway/vendor/model-v1",
    mode: "full-access",
    thinking: "high",
    providerOptions: '{"sandbox_mode":"workspace-write"}',
    prompt: "Handle Slack request.",
  });
}

test("searches Slack channels by name and ID and saves only IDs", async ({ hub, page }) => {
  await hub.signUpAs("owner", {
    name: "Picker Owner",
    email: "picker-owner@example.com",
    password: "picker-owner-password",
  });
  await hub.createOrganization("owner", "Acme");
  const daemon = await hub.connectProviderDaemon("owner", "Acme");
  await hub.seedSlackConnection("owner", "company-slack", "Acme Slack");
  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await page.route(isPickerRequest, (route) =>
    route.fulfill({ json: { result: { status: "ok", data: channelChoices } } }),
  );
  await openSlackDraft(page);
  await configureSlackTrigger(triggers, daemon);

  await expect(page.getByText("Showing part of this workspace.", { exact: false })).toBeVisible();
  const channels = page.getByLabel("Channels", { exact: true });
  await channels.fill("C123");
  await addChannelBySearch(page, "support", /support/u);
  await addChannelBySearch(page, "C305", /release/u);
  await expect(channels).toHaveValue("C123\nC204\nC305");
  await triggers.save("slack-picker-trigger");
  await triggers.openTrigger("slack-picker-trigger");
  await expect(channels).toHaveValue("C123\nC204\nC305");
  await triggers.switchToYaml();
  await triggers.expectYamlContains("C123", "C204", "C305");
  await expect(page.getByRole("textbox", { name: "Trigger YAML" })).not.toContainText("support");
});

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
  await openSlackDraft(page);
  await page.getByRole("combobox", { name: "When this happens" }).click();
  await page.locator('[role="option"][data-value="slack.mention"]').click();
  await page.getByRole("combobox", { name: "Connection", exact: true }).click();
  await page.locator('[role="option"][data-value="company-slack"]').click();
  await expect(
    page.getByText("Slack hasn't granted access to list channels. Add channel is off.", {
      exact: false,
    }),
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

test("keeps manual Slack filters usable when choices are empty or unavailable", async ({
  hub,
  page,
}) => {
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

  let choices: SlackPickerChoices = { ...channelChoices, channels: [], partial: false };
  await page.route(isPickerRequest, (route) =>
    route.fulfill({ json: { result: { status: "ok", data: choices } } }),
  );
  await openSlackDraft(page);
  await expect(page.getByText("No channels found. Enter IDs manually.")).toBeVisible();
  const channels = page.getByLabel("Channels", { exact: true });
  const picker = page.getByRole("combobox", { name: "Add channel" });
  await expect(picker).toBeDisabled();
  await channels.fill("C123");

  choices = { ...choices, availability: "unavailable" };
  await page.getByRole("combobox", { name: "Connection", exact: true }).click();
  await page.locator('[role="option"][data-value="other-slack"]').click();
  await expect(
    page.getByText("Slack choices are unavailable. Enter channel IDs manually."),
  ).toBeVisible();
  await expect(picker).toBeDisabled();
  await expect(channels).toHaveValue("C123");
  await channels.fill("C123\nC456");
  await expect(channels).toHaveValue("C123\nC456");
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
  const release = await holdNextPickerResponse(page);
  const connection = page.getByRole("combobox", { name: "Connection", exact: true });
  const workspace = page.getByRole("combobox", { name: "Choose workspace" });
  try {
    const [first] = await Promise.all([
      page.waitForRequest((request) => isPickerRequest(new URL(request.url()))),
      openSlackDraft(page),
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

test("explains a rejected, rate limited or unauthorized Slack lookup and keeps manual IDs", async ({
  hub,
  page,
}) => {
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

  let lookup: "rejected" | "rate_limited" | "unauthorized" = "rejected";
  await page.route(isPickerRequest, (route) => {
    if (lookup === "rejected") return route.abort();
    const data: SlackPickerChoices = {
      ...channelChoices,
      channels: [],
      partial: false,
      availability: lookup,
    };
    return route.fulfill({ json: { result: { status: "ok", data } } });
  });
  await openSlackDraft(page);
  const channels = page.getByLabel("Channels", { exact: true });
  const picker = page.getByRole("combobox", { name: "Add channel" });
  const connection = page.getByRole("combobox", { name: "Connection", exact: true });
  await channels.fill("C123");

  const states = [
    ["rejected", "company-slack", "Couldn't load Slack choices. Enter IDs manually."],
    ["rate_limited", "other-slack", "Slack is rate limited. Enter channel IDs manually."],
    [
      "unauthorized",
      "company-slack",
      "Slack rejected this connection. Enter channel IDs manually.",
    ],
  ] as const;
  for (const [state, slug, message] of states) {
    if (state !== "rejected") {
      lookup = state;
      await connection.click();
      await page.locator(`[role="option"][data-value="${slug}"]`).click();
    }
    await expect(page.getByText(message)).toBeVisible();
    await expect(picker).toBeDisabled();
    await expect(channels).toHaveValue("C123");
    await expect(channels).toBeEditable();
  }
  await channels.fill("C123\nC456");
  await expect(channels).toHaveValue("C123\nC456");
});

test("does not open the editor or request Slack choices for a member", async ({ hub, page }) => {
  await hub.signUpAs("owner", {
    name: "Picker Owner",
    email: "picker-owner@example.com",
    password: "picker-owner-password",
  });
  await hub.createOrganization("owner", "Acme");
  const daemon = await hub.connectProviderDaemon("owner", "Acme");
  await hub.seedSlackConnection("owner", "company-slack", "Acme Slack");
  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await openSlackDraft(page);
  await configureSlackTrigger(triggers, daemon);
  await triggers.save("slack-picker-trigger");
  await triggers.openTrigger("slack-picker-trigger");
  await openEventFilters(page);
  await expect(page.getByRole("combobox", { name: "Add channel" })).toBeVisible();
  const editor = page.url();

  await hub.addNewMember("owner", "member", {
    name: "Picker Member",
    email: "picker-member@example.com",
    password: "picker-member-password",
  });
  const memberPage = hub.browserPage("member");
  const lookups: string[] = [];
  memberPage.on("request", (request) => {
    if (isPickerRequest(new URL(request.url()))) lookups.push(request.url());
  });
  await memberPage.goto(editor);
  await expect(memberPage.getByRole("alert")).toContainText("Triggers unavailable");
  await expect(memberPage.locator("#trigger-editor-form")).toHaveCount(0);
  await expect(memberPage.getByLabel("Channels", { exact: true })).toHaveCount(0);
  await expect(memberPage.getByRole("combobox", { name: "Add channel" })).toHaveCount(0);
  await expect(memberPage.getByRole("combobox", { name: "Choose workspace" })).toHaveCount(0);
  expect(lookups).toEqual([]);
});
