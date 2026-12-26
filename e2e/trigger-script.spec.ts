import { expect } from "@playwright/test";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

const NAME = "deploy-app";
const PHONE = { width: 390, height: 844 };
const owner = {
  name: "Script Owner",
  email: "trigger-script-owner@example.test",
  password: "trigger-script-owner-password",
};

const yaml = (daemon: string, allowed: string) => `name: ${NAME}
on:
  manual.run:
    filters:
      from_users: ["${allowed}"]
target:
  daemon: ${daemon}
  cwd: /workspace
steps:
  - id: build
    script: ./build.sh
    max_runtime: 10m
  - id: approve
    wait:
      approval:
        message: Deploy the build?
    max_runtime: 1h
`;

test("runs a script and approval trigger from its page on a phone", async ({ hub, page }) => {
  test.slow();
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const daemon = await hub.connectProviderDaemon("owner", "Acme");
  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await triggers.startNew();
  await triggers.switchToYaml();
  await triggers.replaceYaml(yaml(daemon, "someone-else@example.test"));
  await triggers.save(NAME);
  await triggers.openReadView(NAME);
  await page.setViewportSize(PHONE);

  // Named nobody who is signed in: the page says what to add, and where.
  const bar = page.locator('[data-slot="sticky-actions"]');
  await expect(bar.getByRole("button", { name: "Run now" })).toBeDisabled();
  const reason = page.locator("#run-reason-phone");
  await expect(reason).toHaveText("Add your email to the allowed users to run it here. ");
  await page.getByRole("link", { name: "Edit", exact: true }).last().click();
  await triggers.switchToYaml();
  await triggers.replaceYaml(yaml(daemon, owner.email));
  await triggers.save(NAME);
  await triggers.openReadView(NAME);

  await bar.getByRole("button", { name: "Run now" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("This runs a script on the daemon host.");
  await dialog.getByRole("button", { name: "Start run" }).click();
  await bar.getByRole("link", { name: "View run" }).click();
  await expect(page).toHaveURL(/\/activity\/[0-9a-f-]+$/u);
  await expect(page.getByText("Deploy the build?").first()).toBeVisible({ timeout: 45_000 });
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  const confirm = page.getByRole("alertdialog");
  if ((await confirm.count()) > 0) {
    await confirm.getByRole("button", { name: /Approve/u }).click();
  }
  await expect(page.getByText(`Approved by ${owner.email}`, { exact: false })).toBeVisible();
  await expect(
    page.getByText("This run started without a message.", { exact: true }),
  ).toBeVisible();
  const again = page.getByRole("button", { name: "Run again" });
  await expect(again).toBeEnabled({ timeout: 45_000 });
  const runUrl = page.url();

  // The trigger stops naming them: the run says so before the click.
  await triggers.open();
  await triggers.openTrigger(NAME);
  await triggers.switchToYaml();
  await triggers.replaceYaml(yaml(daemon, "someone-else@example.test"));
  await triggers.save(NAME);
  await page.goto(runUrl);
  await expect(again).toBeDisabled();
  await expect(again).toHaveAccessibleDescription(
    "Add your email to the allowed users to run it here.",
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});
