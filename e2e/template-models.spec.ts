import { expect } from "@playwright/test";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

const owner = {
  name: "Model Owner",
  email: "model-owner@example.com",
  password: "model-owner-password",
};

test("a template offers the daemon's models and writes only the one picked", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const daemon = await hub.connectProviderDaemon("owner", "Acme");
  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await triggers.startNew();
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

  await dialog.getByRole("combobox", { name: "Model for the plan step" }).click();
  await page.getByRole("option", { name: /Haiku 4\.5/u }).click();
  await expect(dialog.getByRole("combobox", { name: "Model for the apply step" })).toContainText(
    "Daemon's default",
  );
  await dialog.getByRole("button", { name: "Open in editor" }).click();

  await triggers.switchToYaml();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("textbox", { name: "Trigger YAML" }).click();
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Control+C");
  const yaml = await page.evaluate(() => navigator.clipboard.readText());
  expect(yaml).toContain("model: claude-haiku-4-5");
  expect(yaml.match(/\bmodel:/gu)).toHaveLength(1);
});
