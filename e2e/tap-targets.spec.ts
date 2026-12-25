import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";
import {
  contrastRatio,
  expectNoSidewaysScroll,
  fieldSizes,
  focusRing,
  hitExtent,
} from "./helpers/tap-targets.js";

const AGENT = "opencode/gateway/vendor/model-v1";
const owner = { name: "Tap Owner", email: "tap-owner@example.com", password: "tap-owner-password" };

test("fields are 44 px on a phone and keep their desktop size above it", async ({ hub, page }) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const daemon = await hub.connectProviderDaemon("owner", "Acme");
  await hub.seedSlackConnection("owner", "company-slack", "Acme Slack");
  await hub.seedLegacyTrigger("owner", "existing", "name: existing\non: manual.run\n");
  const triggers = new OrganizationTriggers(page);
  await triggers.open();

  await test.step("the list filters, search and page size", async () => {
    await expectFieldHeights(page, 4);
  });

  await triggers.startNew();
  await triggers.configureSlackMention({
    name: "tap-targets",
    connection: "company-slack",
    daemon,
    cwd: "/workspace/acme",
    users: "U123",
    agent: AGENT,
    mode: "full-access",
    thinking: "low",
    providerOptions: "{}",
    prompt: "Review the request.",
  });

  await test.step("the trigger form: inputs, Select and comboboxes line up", async () => {
    await expectFieldHeights(page, 8);
  });

  await test.step("the form fits a 320 px phone", async () => {
    await page.setViewportSize({ width: 320, height: 800 });
    await expectNoSidewaysScroll(page);
  });
});

const fieldNames = async (page: Page) => (await fieldSizes(page)).map(({ name }) => name);

async function expectFieldHeights(page: Page, atLeast: number) {
  await page.setViewportSize({ width: 1280, height: 900 });
  // A page's heading is on screen before its fields are, so measure once they are drawn.
  await expect.poll(async () => (await fieldNames(page)).length).toBeGreaterThanOrEqual(atLeast);
  const desktop = await fieldSizes(page);
  for (const { name, height } of desktop) expect(height, name).toBeLessThanOrEqual(32);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => fieldNames(page)).toEqual(desktop.map(({ name }) => name));
  for (const { name, height } of await fieldSizes(page)) {
    expect(height, name).toBeGreaterThanOrEqual(44);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

test("breadcrumb and settings tab links have 44 px hit areas on a phone and look the same", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const org = /\/o\/[^/]+\//u.exec(page.url())?.[0] ?? "/";
  await page.goto(new URL(`${org}settings/team`, page.url()).toString());
  const tab = page.getByRole("link", { name: "API keys", exact: true });
  const trail = page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link");

  await test.step("above a phone the tab keeps its 36 px box and answers only inside it", async () => {
    await page.setViewportSize({ width: 1280, height: 900 });
    expect((await tab.boundingBox())?.height).toBe(36);
    expect((await hitExtent(tab)).height).toBeLessThanOrEqual(37);
  });

  await test.step("on a phone the tab answers over 44 px without moving", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    expect((await tab.boundingBox())?.height).toBe(36);
    const reach = await hitExtent(tab);
    expect(Math.round(reach.height)).toBeGreaterThanOrEqual(44);
    expect(Math.round(reach.width)).toBeGreaterThanOrEqual(44);
  });

  await test.step("on a phone each breadcrumb link answers over 44 px and the header stays 48 px", async () => {
    expect(await trail.count()).toBeGreaterThanOrEqual(2);
    for (const link of await trail.all()) {
      const box = await link.boundingBox();
      expect(box?.height).toBeGreaterThanOrEqual(44);
      expect(box?.width).toBeGreaterThanOrEqual(44);
      expect(Math.round((await hitExtent(link)).height)).toBeGreaterThanOrEqual(44);
    }
    const header = await page.locator("header").first().boundingBox();
    expect(header?.height).toBe(48);
  });

  await test.step("at 320 px neighbouring breadcrumb links do not overlap", async () => {
    await page.setViewportSize({ width: 320, height: 800 });
    const boxes = await Promise.all((await trail.all()).map((link) => link.boundingBox()));
    expect(boxes.length).toBeGreaterThanOrEqual(2);
    for (const [index, box] of boxes.entries()) {
      expect(box, `link ${String(index + 1)}`).not.toBeNull();
      const next = boxes[index + 1];
      if (next === undefined) continue;
      expect((box?.x ?? 0) + (box?.width ?? 0), `link ${String(index + 1)}`).toBeLessThanOrEqual(
        next?.x ?? 0,
      );
    }
  });

  await test.step("at 320 px each breadcrumb focus ring is on screen and has 3:1 contrast with the header", async () => {
    for (const link of await trail.all()) {
      const ring = await focusRing(page, link);
      expect(ring.width).toBeGreaterThan(0);
      expect(ring.top).toBeGreaterThanOrEqual(0);
      expect(ring.left).toBeGreaterThanOrEqual(0);
      expect(ring.right).toBeLessThanOrEqual(320);
      expect(contrastRatio(ring.color, ring.background)).toBeGreaterThanOrEqual(3);
    }
  });

  await test.step("above a phone each breadcrumb link is at least 24 px tall and its ring is not cut off by the trail", async () => {
    await page.setViewportSize({ width: 1280, height: 900 });
    expect(await trail.count()).toBeGreaterThanOrEqual(2);
    await page.locator("header").getByRole("button", { name: "Toggle Sidebar" }).focus();
    for (const link of await trail.all()) {
      expect((await link.boundingBox())?.height).toBeGreaterThanOrEqual(24);
      const ring = await focusRing(page, link);
      expect(ring.width).toBeGreaterThan(0);
      expect(ring.top).toBeGreaterThanOrEqual(ring.frame.top);
      expect(ring.bottom).toBeLessThanOrEqual(ring.frame.bottom);
      expect(ring.left).toBeGreaterThanOrEqual(ring.frame.left);
      expect(ring.right).toBeLessThanOrEqual(ring.frame.right);
    }
  });
});

test("the role Selects on the team page are 44 px on a phone and keep their desktop size above it", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const org = /\/o\/[^/]+\//u.exec(page.url())?.[0] ?? "/";
  await page.goto(new URL(`${org}settings/team`, page.url()).toString());
  await expect(page.getByRole("combobox").first()).toBeVisible();
  await expectFieldHeights(page, 1);
  await page.getByRole("button", { name: "Invite member" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expectFieldHeights(page, 2);
});

test("a checkbox row is 44 px taller-hit on a phone and a tap at its edge toggles it", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const daemon = await hub.connectProviderDaemon("owner", "Acme");
  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await triggers.startNew();
  await triggers.configureManual({
    name: "checkbox-target",
    daemon,
    cwd: "/workspace/acme",
    agent: AGENT,
    mode: "full-access",
    thinking: "low",
    prompt: "Review the request.",
  });
  await page.getByRole("button", { name: "When the agent finishes" }).click();
  const rows = page.locator("label").filter({ has: page.getByRole("checkbox") });
  expect(await rows.count()).toBeGreaterThanOrEqual(2);
  await page.setViewportSize({ width: 1280, height: 900 });
  const desktop = await Promise.all((await rows.all()).map((row) => row.boundingBox()));
  await page.setViewportSize({ width: 320, height: 900 });
  for (const [index, row] of (await rows.all()).entries()) {
    const box = await row.boundingBox();
    const before = desktop[index];
    expect(box?.height, `row ${String(index + 1)}`).toBeGreaterThanOrEqual(44);
    expect(box?.width).toBeGreaterThanOrEqual(44);
    expect(before?.height).toBeLessThan(box?.height ?? 0);
    const checkbox = row.getByRole("checkbox");
    const was = await checkbox.isChecked();
    await row.click({ position: { x: 4, y: (box?.height ?? 0) - 4 } });
    expect(await checkbox.isChecked()).toBe(!was);
  }
  await expectNoSidewaysScroll(page);
});

async function expectPhoneTarget(link: Locator, name: string) {
  const box = await link.boundingBox();
  expect(box?.height, name).toBeGreaterThanOrEqual(44);
  expect(Math.round((await hitExtent(link)).height), name).toBeGreaterThanOrEqual(44);
}

test("sign-in links are 44 px tall at 320 px and keep their text size above a phone", async ({
  hub,
  page,
}) => {
  await hub.visitHome();
  const create = page.getByRole("button", { name: "Create an account", exact: true });
  const forgot = page.getByRole("button", { name: "Forgot password?", exact: true });
  const links = [create, forgot];
  await expect(create).toBeVisible();

  await page.setViewportSize({ width: 1280, height: 900 });
  for (const link of links) expect((await link.boundingBox())?.height).toBeLessThanOrEqual(24);

  await page.setViewportSize({ width: 320, height: 800 });
  for (const [index, link] of links.entries())
    await expectPhoneTarget(link, `link ${String(index + 1)}`);
  await expectNoSidewaysScroll(page);
});

test("run links in Activity and the trigger view are 44 px tall at 320 px", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const daemon = await hub.connectProviderDaemon("owner", "Acme");
  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await triggers.startNew();
  await triggers.configureManual({
    name: "tap-run",
    daemon,
    cwd: "/workspace/acme",
    agent: AGENT,
    mode: "full-access",
    thinking: "low",
    prompt: "Review the request.",
  });
  await triggers.save("tap-run");
  await hub.seedTriggerRun("tap-run", { minutesAgo: 3, status: "succeeded" });
  await page.setViewportSize({ width: 320, height: 800 });

  await test.step("the trigger view's View run link", async () => {
    await triggers.openReadView("tap-run");
    const link = page.getByRole("link", { name: "View run", exact: true }).first();
    await expect(link).toBeVisible();
    await expectPhoneTarget(link, "View run");
    await expectNoSidewaysScroll(page);
  });

  await test.step("the trigger name link on an Activity row", async () => {
    const org = /\/o\/[^/]+\//u.exec(page.url())?.[0] ?? "/";
    await page.goto(new URL(`${org}activity`, page.url()).toString());
    await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
    const link = page.getByRole("link", { name: "tap-run", exact: true }).first();
    await expect(link).toBeVisible();
    await expectPhoneTarget(link, "Activity row link");
    await expectNoSidewaysScroll(page);
  });
});
