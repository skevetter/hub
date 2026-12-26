import { expect, type Page } from "@playwright/test";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

const SHOTS = process.env["CALL_STEPS_SHOTS"];
const owner = {
  name: "Event Owner",
  email: "event-owner@example.com",
  password: "event-owner-password",
};
const AGENT = "claude/claude-haiku-4-5";

async function yamlOnScreen(page: Page, triggers: OrganizationTriggers): Promise<string> {
  await triggers.switchToYaml();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("textbox", { name: "Trigger YAML" }).click();
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Control+C");
  return page.evaluate(() => navigator.clipboard.readText());
}

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`edits a template with two events in the form at ${String(viewport.width)}px`, async ({
    hub,
    page,
  }) => {
    test.setTimeout(90_000);
    await hub.signUpAs("owner", owner);
    await hub.createOrganization("owner", "Acme");
    const daemon = await hub.connectProviderDaemon("owner", "Acme");
    await hub.seedGitHubConnection("Acme", "acme-github");
    await hub.seedGitHubRepository("acme-github", "acme/webapp");
    await hub.seedGitHubRepository("acme-github", "acme/api");
    const triggers = new OrganizationTriggers(page);
    await triggers.open();
    await triggers.startNew();
    await page.setViewportSize(viewport);
    await page.getByRole("button", { name: /^Start from a template/u }).click();
    await page.getByRole("button", { name: /^Show all/u }).click();
    await page.getByRole("button", { name: "Use template: Review a pull request" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Daemon", { exact: true }).fill(daemon);
    await dialog.getByLabel("Working directory", { exact: true }).fill("/workspace/acme");
    for (const [label, value] of [
      ["Repository", "acme/webapp"],
      ["GitHub connection", "acme-github"],
    ] as const) {
      await dialog.getByLabel(label, { exact: true }).fill(value);
    }
    const who = dialog.getByLabel(/^(Who|GitHub users)/u);
    if ((await who.count()) > 0) await who.first().fill("alice");
    await dialog.getByRole("button", { name: "Open in editor" }).click();

    await expect(page.getByRole("radio", { name: "Form" })).toBeChecked();
    const second = page.getByRole("group", { name: "Event 2" });
    await second.getByLabel("Repository", { exact: true }).fill("acme/api");
    await page.getByRole("combobox", { name: "Agent", exact: true }).click();
    await page.locator(`[role="option"][data-value="${AGENT}"]`).click();
    // Another model starts with no execution mode chosen.
    await page.getByRole("combobox", { name: "Execution mode", exact: true }).click();
    await page.getByRole("option").first().click();
    if (SHOTS !== undefined) {
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.screenshot({
          path: `${SHOTS}/events-${String(viewport.width)}-${theme}.png`,
          fullPage: true,
        });
      }
    }
    await triggers.save("review-pull-request");

    await triggers.openTrigger("review-pull-request");
    await expect(page.getByRole("radio", { name: "Form" })).toBeChecked();
    await expect(second.getByLabel("Repository", { exact: true })).toHaveValue("acme/api");
    const yaml = await yamlOnScreen(page, triggers);
    expect(yaml).toContain("acme/api");
    expect(yaml).toContain("acme/webapp");
    expect(yaml).toContain("claude-haiku-4-5");
  });
}
