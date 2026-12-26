import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

const SHOTS = "/tmp/hub-ui/trigger-history-shots";
const NAME = "review-queue";
const FIRST = "Review the queue.";
const SECOND = "Review the queue and label it.";
const owner = {
  name: "History Owner",
  email: "trigger-history-owner@example.test",
  password: "trigger-history-owner-password",
};

test("restores a trigger's first version and keeps it off, and shows a member no history", async ({
  hub,
  page,
}) => {
  // Three saves, two widths, both themes and a second account do not fit the default 30 s on CI.
  test.slow();
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const daemon = await hub.connectProviderDaemon("owner", "Acme");
  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await triggers.startNew();
  await triggers.configureManual({
    name: NAME,
    daemon,
    cwd: "/workspace",
    agent: "codex/gpt-5.4",
    mode: "full-access",
    thinking: "high",
    prompt: FIRST,
  });
  await triggers.allowManualActor(owner.email);
  await triggers.save(NAME);
  await triggers.openReadView(NAME);
  const triggerUrl = page.url();

  await page.getByRole("button", { name: "Run now" }).click();
  await page.getByRole("link", { name: "View run" }).first().click();
  await expect(page).toHaveURL(/\/activity\/[0-9a-f-]+$/u);
  const runUrl = page.url();

  await page.goto(`${triggerUrl}/edit`);
  await page.getByLabel("Instructions", { exact: true }).fill(SECOND);
  await page.getByRole("button", { name: "Save changes", exact: true }).first().click();
  await expect(page.getByText("Trigger saved").first()).toBeVisible();
  await page.goto(triggerUrl);
  await page.getByRole("button", { name: "Turn off", exact: true }).click();
  await page.getByRole("button", { name: "Turn off trigger" }).click();
  await expect(page.getByText("Off", { exact: true })).toBeVisible();

  const history = page.getByRole("region", { name: "History" });
  await expect(history.getByRole("button", { name: /^Version 3/u })).toContainText("Current");

  // The run started before both changes, and its page says so.
  await page.goto(runUrl);
  await page.getByRole("link", { name: "Version 1", exact: true }).click();
  await expect(page).toHaveURL(/#version-1$/u);
  const first = page.getByRole("region", { name: /^Version 1/u });
  await expect(first).toBeVisible();

  await first.getByRole("button", { name: "Restore", exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: `Restore version 1 of ${NAME}?` });
  await expect(dialog).toContainText("The trigger stays off");
  const changes = dialog.getByRole("textbox", { name: "What restoring changes" });
  await expect(changes).toContainText(`- `);
  await expect(changes).toContainText(FIRST);
  await captureThemes(page, "restore-dialog");
  await dialog.getByRole("button", { name: "Restore version" }).click();

  await expect(page.getByText("Version 1 restored")).toBeVisible();
  const fourth = history.getByRole("button", { name: /^Version 4/u });
  await expect(fourth).toContainText(`Current. Saved by ${owner.name}. Same as version 1`);
  // The exact time is on the page, not only in a tooltip a phone cannot open.
  await expect(fourth.locator("time")).toHaveText(/\d{4}, \d{1,2}:\d{2}/u);
  await expect(page.getByText("Off", { exact: true })).toBeVisible();
  await fourth.click();
  const changed = page.getByRole("textbox", { name: "Changes in version 4" });
  await expect(changed).toContainText(FIRST);
  await expect(changed).not.toContainText("enabled: true");
  await expect(changed).toContainText("run:");
  await captureThemes(page, "history");

  await hub.addNewMember("owner", "member", {
    name: "History Member",
    email: "trigger-history-member@example.test",
    password: "trigger-history-member-password",
  });
  const memberPage = hub.browserPage("member");
  await memberPage.goto(triggerUrl);
  await expect(memberPage.getByRole("heading", { name: NAME, level: 1 })).toBeVisible();
  await expect(memberPage.getByRole("heading", { name: "Facts" })).toBeVisible();
  await expect(memberPage.getByRole("heading", { name: "History" })).toHaveCount(0);
  await memberPage.goto(runUrl);
  await expect(memberPage.getByRole("heading", { name: NAME, level: 1 })).toBeVisible();
  await expect(memberPage.getByRole("link", { name: /^Version \d+$/u })).toHaveCount(0);
});

async function captureThemes(page: Page, name: string): Promise<void> {
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${colorScheme}\\b`, "u"));
      await page.screenshot({
        path: join(SHOTS, `${name}-${viewport.width}-${colorScheme}.png`),
        fullPage: true,
        animations: "disabled",
      });
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}
