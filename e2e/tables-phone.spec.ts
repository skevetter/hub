import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./app.js";

const PHONE = { width: 320, height: 700 };
const owner = {
  name: "Phone Table Owner",
  email: "phone-table-owner@example.com",
  password: "phone-table-owner-password",
};

test("a table without a state block stacks on a phone, so no value is cut or clipped", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await page.setViewportSize(PHONE);

  await test.step("team: the member's name and email are whole", async () => {
    await openSettings(page, "team");
    const row = page.getByRole("table", { name: "Members" }).getByRole("row").nth(1);
    await expectWhole(row.getByText(owner.name, { exact: true }));
    await expectWhole(row.getByText(owner.email, { exact: true }));
    await expect(row.getByText("Role", { exact: true })).toBeVisible();
  });

  await test.step("usage: every value of a history row sits inside the card", async () => {
    await openSettings(page, "usage");
    const table = page.getByRole("table", { name: "History" });
    const row = table.getByRole("row").filter({ hasText: "Provisioned" });
    await expect(row).toHaveCount(1);
    const cells = row.getByRole("cell");
    await expect(cells).toHaveCount(4);
    const card = await boxOf(table.locator("xpath=ancestor::*[@data-slot='table-container']"));
    for (let index = 0; index < 4; index += 1) {
      const cell = await boxOf(cells.nth(index));
      expect(cell.x).toBeGreaterThanOrEqual(card.x);
      expect(cell.x + cell.width).toBeLessThanOrEqual(card.x + card.width);
    }
    await expectWhole(page.getByRole("table", { name: "Limits" }).getByText("Members can invite"));
  });
});

async function openSettings(page: Page, section: "team" | "usage"): Promise<void> {
  const prefix = /^\/o\/[^/]+/u.exec(new URL(page.url()).pathname)?.[0];
  if (prefix === undefined) throw new Error("not inside an organization");
  await page.goto(new URL(`${prefix}/settings/${section}`, page.url()).toString());
}

async function expectWhole(text: Locator): Promise<void> {
  await expect(text).toBeVisible();
  const cut = await text.evaluate((node) => node.scrollWidth - node.clientWidth);
  expect(cut).toBeLessThanOrEqual(0);
}

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (box === null) throw new Error("element is not on screen");
  return box;
}
