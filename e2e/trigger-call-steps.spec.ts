import { expect } from "@playwright/test";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

const SHOTS = process.env["CALL_STEPS_SHOTS"];
const owner = {
  name: "Call Owner",
  email: "call-owner@example.com",
  password: "call-owner-password",
};

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`changes a template's request step in the form at ${String(viewport.width)}px`, async ({
    hub,
    page,
  }) => {
    test.setTimeout(90_000);
    await hub.signUpAs("owner", owner);
    await hub.createOrganization("owner", "Acme");
    const daemon = await hub.connectProviderDaemon("owner", "Acme");
    const triggers = new OrganizationTriggers(page);
    await triggers.open();
    await triggers.startNew();
    await page.setViewportSize(viewport);
    await page.getByRole("button", { name: /^Start from a template/u }).click();
    await page.getByRole("button", { name: /^Show all/u }).click();
    await page.getByRole("button", { name: "Use template: Plan, approve, apply" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Daemon", { exact: true }).fill(daemon);
    await dialog.getByLabel("Working directory", { exact: true }).fill("/workspace/acme");
    for (const [label, value] of [
      ["Who may run it", owner.email],
      ["Base branch", "main"],
      ["Repository", "acme/webapp"],
      ["GitHub connection", "acme-github"],
      ["Install command", "true"],
    ] as const) {
      await dialog.getByLabel(label, { exact: true }).fill(value);
    }
    await dialog.getByRole("button", { name: "Open in editor" }).click();
    await expect(page.getByRole("radio", { name: "Form" })).toBeChecked();

    const request = page
      .getByRole("region", { name: /^Step \d+:/u })
      .filter({ hasText: "Request:" });
    await request
      .first()
      .getByRole("button", { name: /^Edit step/u })
      .click();
    const open = page
      .getByRole("region", { name: /^Step \d+:/u })
      .filter({ has: page.getByLabel("URL", { exact: true }) });
    await expect(open.getByLabel("Body (JSON)", { exact: true })).toBeVisible();
    const body = open.getByLabel("Body (JSON)", { exact: true });
    const before = await body.inputValue();
    expect(before).toContain('"title"');
    await body.fill(before.replace(/("title": )"[^\n]*"/u, '$1"A new title"'));
    if (SHOTS !== undefined) {
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await open.screenshot({ path: `${SHOTS}/request-${String(viewport.width)}-${theme}.png` });
      }
    }
    await triggers.save("plan-approve-apply");

    await triggers.openTrigger("plan-approve-apply");
    await expect(page.getByRole("radio", { name: "Form" })).toBeChecked();
    await triggers.switchToYaml();
    // The editor draws only the lines in view, so read the whole document off the clipboard.
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByRole("textbox", { name: "Trigger YAML" }).click();
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Control+C");
    const yaml = await page.evaluate(() => navigator.clipboard.readText());
    expect(yaml).toContain('title: "A new title"');
  });
}
