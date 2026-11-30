import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

const owner = {
  name: "Menu Owner",
  email: "menu-owner@example.com",
  password: "menu-owner-password",
};

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(results.violations.map(({ id }) => id)).toEqual([]);
}

test("the skip link stays out of the tab order while the account menu hides the page", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const skip = page.getByRole("link", { name: "Skip to content", includeHidden: true });
  await expect(skip).not.toHaveAttribute("tabindex", /.*/u);

  await page.getByRole("button", { name: owner.email }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(skip).toHaveAttribute("tabindex", "-1");
  await expectNoViolations(page);

  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(skip).not.toHaveAttribute("tabindex", /.*/u);
});

test("a read-only YAML view takes keyboard focus so it can be scrolled", async ({ hub, page }) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await hub.seedLegacyTrigger("owner", "existing", "name: existing\non: manual.run\n");
  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await triggers.openTrigger("existing");

  const yaml = page.getByRole("textbox", { name: "Trigger YAML" });
  await expect(yaml).toHaveAttribute("aria-readonly", "true");
  await yaml.focus();
  await expect(yaml).toBeFocused();
  await expectNoViolations(page);
});
