import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import { test } from "./app.js";
import { expectLabelsContainVisibleText } from "./helpers/label-in-name.js";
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
  const found = results.violations.map(({ id, nodes }) => ({
    id,
    nodes: nodes.map(({ target, html }) => ({ target, html: html.slice(0, 160) })),
  }));
  expect(found).toEqual([]);
}

test("the page behind the account menu is inert while it is open and passes axe", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const inert = page.locator("[inert]");
  await expect(inert).toHaveCount(0);

  await page.getByRole("button", { name: owner.email }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(inert).not.toHaveCount(0);
  await expectNoViolations(page);

  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(inert).toHaveCount(0);
  await expect(page.getByRole("button", { name: owner.email })).toBeFocused();
});

test("the sidebar buttons keep their visible text in their accessible name", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await expect(page.getByRole("button", { name: /Acme.*Organization$/ })).toBeVisible();
  await expect(page.getByRole("button", { name: owner.email })).toBeVisible();
  await expect(page.getByRole("button", { name: "Search", exact: true })).toBeVisible();
  await expectLabelsContainVisibleText(page);
});

test("the collapsed sidebar keeps control names and hides the group label", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const toggle = page.getByRole("button", { name: "Toggle Sidebar" });
  const nav = page.getByRole("navigation", { name: "Organization", exact: true });
  await expect.poll(() => nav.ariaSnapshot()).toContain("Setup");
  await toggle.click();
  await expect(page.locator('[data-collapsible="icon"]')).toBeVisible();
  await expect.poll(() => nav.ariaSnapshot()).not.toContain("Setup");
  await expect(page.getByRole("button", { name: /Acme.*Organization$/ })).toBeVisible();
  await expect(page.getByRole("button", { name: owner.email })).toBeVisible();
  await expect(page.getByRole("button", { name: "Search", exact: true })).toBeVisible();
  await expectLabelsContainVisibleText(page);
  await toggle.click();
  await expect.poll(() => nav.ariaSnapshot()).toContain("Setup");
});

test("a read-only YAML view takes keyboard focus so it can be scrolled", async ({ hub, page }) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const notes = Array.from({ length: 200 }, (_, line) => `# note ${line}\n`).join("");
  await hub.seedLegacyTrigger("owner", "existing", `name: existing\non: manual.run\n${notes}`);
  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await triggers.openTrigger("existing");

  const yaml = page.getByRole("textbox", { name: "Trigger YAML" });
  await expect(yaml).toHaveAttribute("aria-readonly", "true");
  await yaml.focus();
  await expect(yaml).toBeFocused();
  const scroller = page.locator(".cm-scroller");
  await page.keyboard.press("PageDown");
  await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  await expectNoViolations(page);
});
