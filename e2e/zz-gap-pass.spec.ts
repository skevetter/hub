import { AxeBuilder } from "@axe-core/playwright";
import type { Browser, Page } from "@playwright/test";
import auditConsole from "node:console";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TestDaemon } from "../src/daemons/test-utils/hub-harness.js";
import { test as browserTest } from "./app.js";
import type { PaseoHub } from "./helpers/hub.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

// Throwaway gap audit: dark theme, refusal bodies, Billing and the live session page.
// Writes screenshots and report.jsonl to GAP_SHOTS_DIR. Never merged.

const test = browserTest.extend<{ auditSessions: void }>({
  auditSessions: [
    async ({ browserName: _browserName }, run) => {
      const flag = "PASEO_HUB_INTERACTIVE_SESSIONS";
      const previous = process.env[flag];
      process.env[flag] = "true";
      try {
        await run();
      } finally {
        if (previous === undefined) delete process.env[flag];
        else process.env[flag] = previous;
      }
    },
    { auto: true },
  ],
});

const OUT = process.env["GAP_SHOTS_DIR"] ?? "/tmp/hub-ui/gap";
const SIZES = [
  { label: "1280", width: 1280, height: 800 },
  { label: "320", width: 320, height: 640 },
] as const;
type Size = (typeof SIZES)[number];
type Theme = "light" | "dark";
type Walk = "desktop" | "both" | "none";

interface Screen {
  group: string;
  url: string;
  themes?: readonly Theme[];
  walk?: Walk;
  sizes?: readonly Size["label"][];
  prepare?: (page: Page) => Promise<void>;
}

interface Account {
  name: string;
  email: string;
  password: string;
}

const interactive =
  'a,button,input,select,textarea,[role="menuitem"],[role="tab"],[role="link"],[role="button"],[tabindex="0"]';
const account = (role: string): Account => ({
  name: `Gap ${role}`,
  email: `gap-${role}@example.com`,
  password: `gap-${role}-password`,
});
const orgName = "Gap Org";

interface FocusBaseline {
  style: (element: Element) => string;
  controls: Element[];
  elements: Map<Element, number>;
  baseline: Map<Element, string>;
}
declare global {
  interface Window {
    gapFocus?: FocusBaseline;
  }
}

function brief(value: unknown, length = 160) {
  return String(value).split(/\r?\n/u, 1).join("").slice(0, length);
}

async function record(entry: Record<string, unknown>) {
  await mkdir(OUT, { recursive: true });
  await appendFile(join(OUT, "report.jsonl"), `${JSON.stringify(entry)}\n`);
  auditConsole.log(`GAP ${JSON.stringify(entry).slice(0, 900)}`);
}

async function attempt<T>(where: string, run: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await run();
  } catch (error) {
    return { error: `${where}: ${brief(error instanceof Error ? error.message : error)}` };
  }
}

async function step(where: string, run: () => Promise<unknown>) {
  const result = await attempt(where, run);
  if (typeof result === "object" && result !== null && "error" in result) await record(result);
}

async function settle(page: Page) {
  await Promise.race([
    page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined),
    delay(5_000, undefined, { ref: false }),
  ]);
}

async function visit(page: Page, url: string) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
  await settle(page);
}

function pathOf(url: string) {
  const { pathname, search } = new URL(url);
  return `${pathname}${search}`.replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, ":id");
}

async function layout(page: Page) {
  return page.evaluate(() => {
    const scroller = document.scrollingElement;
    const width = scroller?.clientWidth ?? window.innerWidth;
    const boxes = Array.from(document.querySelectorAll("body *"))
      .map((element) => ({ element, box: element.getBoundingClientRect() }))
      .filter(({ box }) => box.width > 0 && (box.right > width + 1 || box.left < -1));
    boxes.sort((a, b) => b.box.width - a.box.width);
    const targets = Array.from(
      document.querySelectorAll('a[href],button,input,select,textarea,[role="button"]'),
    )
      .filter((el) => el.getClientRects().length > 0)
      .map((el) => ({ el, box: el.getBoundingClientRect() }));
    const small = targets.filter(({ box }) => box.width < 44 || box.height < 44);
    const tiny = targets.filter(({ box }) => box.width < 24 || box.height < 24);
    return {
      h1: Array.from(document.querySelectorAll("h1"), (h) => (h as HTMLElement).innerText.trim()),
      overflowX: (scroller?.scrollWidth ?? width) > width,
      outside: boxes.slice(0, 3).map(({ element }) => element.localName + "." + element.className),
      targets: targets.length,
      under44: small.length,
      under24: tiny.length,
      tinyNames: tiny
        .slice(0, 3)
        .map(({ el }) =>
          (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 30),
        ),
    };
  });
}

async function axe(page: Page) {
  const result = await Promise.race([
    new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze(),
    delay(15_000, undefined, { ref: false }),
  ]);
  if (result === undefined) throw new Error("axe exceeded 15 seconds");
  return result.violations
    .filter(({ impact }) => impact === "serious" || impact === "critical")
    .map(({ id, nodes }) => ({
      id,
      count: nodes.length,
      target: brief(nodes[0]?.target[0] ?? "", 80),
      why: brief(nodes[0]?.any[0]?.message ?? nodes[0]?.failureSummary ?? "", 140),
      html: brief(nodes[0]?.html ?? "", 200),
    }));
}

function keyboardBaseline(selector: string) {
  const style = (element: Element) => {
    const css = getComputedStyle(element);
    const outline = css.outlineStyle === "none" ? "" : `${css.outlineWidth} ${css.outlineColor}`;
    return [outline, css.boxShadow, css.backgroundColor, css.borderColor, css.borderWidth].join(
      "|",
    );
  };
  const controls = Array.from(document.querySelectorAll(selector)).filter(
    (element) =>
      element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility === "visible" &&
      element.closest('[aria-hidden="true"],[inert],:disabled,[aria-disabled="true"]') === null,
  );
  window.gapFocus = {
    style,
    controls,
    elements: new Map(controls.map((element, index) => [element, index + 1])),
    baseline: new Map(controls.map((element) => [element, style(element)])),
  };
}

async function focusState(page: Page) {
  return page.evaluate(() => {
    const state = window.gapFocus;
    const node = document.activeElement;
    if (!state || !node || node === document.body) return { id: 0, ring: false, inView: false };
    if (!state.elements.has(node)) state.elements.set(node, state.elements.size + 1);
    const fits = (rect: DOMRect) =>
      rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.top >= 0;
    const rect = node.getBoundingClientRect();
    const before = state.baseline.get(node);
    return {
      id: state.elements.get(node) ?? 0,
      ring: before !== undefined && state.style(node) !== before,
      inView: fits(rect) && rect.right <= innerWidth && rect.bottom <= innerHeight,
    };
  });
}

async function focusName(page: Page) {
  const snapshot = await page.locator(":focus").ariaSnapshot({ timeout: 500 });
  const match = /^\s*-\s+(\S+?)(?=\s|:|$)(?:\s+"((?:\\.|[^"\\])*)")?/u.exec(snapshot);
  return `${match?.[1] ?? "?"}:${brief(match?.[2] ?? "", 26)}`;
}

async function missedControls(page: Page, seen: number[]) {
  return page.evaluate((ids) => {
    const state = window.gapFocus;
    if (!state) return [];
    const visited = new Set(ids);
    return state.controls
      .filter((element) => !visited.has(state.elements.get(element) ?? 0))
      .map(
        (el) =>
          `${el.getAttribute("role") ?? el.localName}:${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 30)}`,
      );
  }, seen);
}

function stopProblems(state: { ring: boolean; inView: boolean }, index: number, name = "?") {
  return [
    ...(state.ring ? [] : [`noRing@${index}:${name}`]),
    ...(state.inView ? [] : [`offscreen@${index}:${name}`]),
  ];
}

async function problemShot(page: Page, stem: string, index: number, shots: number) {
  if (shots >= 4) return shots;
  await attempt("problem-shot", () => page.screenshot({ path: `${stem}-focus-${index}.png` }));
  return shots + 1;
}

async function tabWalk(page: Page, stem: string) {
  const focusShot = `${stem}-focus.png`;
  let shots = 0;
  await page.evaluate(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
  });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.evaluate(keyboardBaseline, interactive);
  const names: string[] = [];
  const seen = new Map<number, number>();
  const sequence: number[] = [];
  const problems: string[] = [];
  for (let index = 1; index <= 60; index++) {
    await page.keyboard.press("Tab");
    const state = await focusState(page);
    sequence.push(state.id);
    if (index === 4) await attempt("focus-shot", () => page.screenshot({ path: focusShot }));
    if (state.id > 0 && !seen.has(state.id)) {
      seen.set(state.id, index);
      const name = await attempt("name", () => focusName(page));
      names.push(typeof name === "string" ? name : "?");
      const found = stopProblems(state, index, names.at(-1));
      problems.push(...found);
      if (found.length > 0) shots = await problemShot(page, stem, index, shots);
    }
  }
  const trap = sequence.findIndex(
    (id, i) => id > 0 && sequence[i - 1] === id && sequence[i - 2] === id,
  );
  const missed = await missedControls(page, sequence);
  return {
    stops: names.length,
    first: names[0],
    trapAt: trap < 0 ? null : trap + 1,
    problems: problems.slice(0, 6),
    missed: missed.length,
    missedNames: missed.slice(0, 5),
    names: names.slice(0, 14),
  };
}

async function capture(
  page: Page,
  shot: { group: string; theme: Theme; size: Size; walk: boolean; note?: string },
) {
  const { group, theme, size } = shot;
  const stem = `${group}-${theme}-${size.label}`;
  const entry: Record<string, unknown> = { group, theme, size: size.label };
  entry["path"] = pathOf(page.url());
  if (shot.note) entry["note"] = shot.note;
  entry["htmlClass"] = await attempt("class", () =>
    page.evaluate(() => document.documentElement.className),
  );
  entry["layout"] = await attempt("layout", () => layout(page));
  await attempt("shot", () => page.screenshot({ path: join(OUT, `${stem}.png`), fullPage: true }));
  entry["axe"] = await attempt("axe", () => axe(page));
  if (shot.walk)
    entry["keyboard"] = await attempt("keyboard", () => tabWalk(page, join(OUT, stem)));
  await record(entry);
}

function walkFor(walk: Walk, size: Size) {
  return walk === "both" || (walk === "desktop" && size.label === "1280");
}

async function shoot(page: Page, screen: Screen, theme: Theme, size: Size) {
  await page.setViewportSize({ width: size.width, height: size.height });
  await visit(page, screen.url);
  const note = await attempt("prepare", async () => screen.prepare?.(page));
  const failed = typeof note === "object" && note !== null && "error" in note;
  await capture(page, {
    group: screen.group,
    theme,
    size,
    walk: walkFor(screen.walk ?? "desktop", size),
    ...(failed ? { note: note.error } : {}),
  });
}

async function sweep(page: Page, screens: Screen[], defaultThemes: readonly Theme[] = ["dark"]) {
  for (const screen of screens) {
    for (const theme of screen.themes ?? defaultThemes) {
      await page.emulateMedia({ colorScheme: theme });
      const sizes = SIZES.filter((size) => screen.sizes?.includes(size.label) ?? true);
      for (const size of sizes) {
        await step(`${screen.group}:${theme}:${size.label}`, () =>
          shoot(page, screen, theme, size),
        );
      }
    }
  }
}

async function signIn(page: Page, who: Account, origin: string) {
  await page.goto(origin, { timeout: 15_000 });
  const form = page.getByRole("form", { name: "Sign in" });
  await form.getByLabel("Email").fill(who.email);
  await form.getByLabel("Password").fill(who.password);
  await form.getByRole("button", { name: "Sign in", exact: true }).click();
  await form.waitFor({ state: "hidden", timeout: 10_000 });
  await settle(page);
  const choose = page
    .getByRole("list", { name: "Organizations" })
    .getByRole("button", { name: orgName });
  if (await choose.isVisible()) await choose.click({ timeout: 3_000 });
  await page
    .getByRole("navigation", { name: "Organization", exact: true })
    .waitFor({ timeout: 10_000 });
}

async function secondPage(browser: Browser, who: Account, origin: string) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  await signIn(page, who, origin);
  return page;
}

async function slugOf(hub: PaseoHub) {
  const [row] = await hub
    .primaryApplication()
    .query("select slug from organization where name = $1", [orgName]);
  const slug = row?.["slug"];
  if (typeof slug !== "string") throw new Error("Organization slug unavailable");
  return slug;
}

async function openOverlay(page: Page, name: string, dialog: string) {
  await page.getByRole("button", { name, exact: true }).first().click({ timeout: 3_000 });
  await page.getByRole("dialog", { name: dialog }).waitFor({ timeout: 3_000 });
}

async function openAccountMenu(page: Page, email: string) {
  const trigger = page.getByRole("button", { name: email }).first();
  if (!(await trigger.isVisible())) await openMore(page);
  await trigger.click({ timeout: 3_000 });
  await page.getByRole("menu").waitFor({ timeout: 3_000 });
}

async function openMore(page: Page) {
  await page
    .getByRole("navigation", { name: "Quick navigation" })
    .getByRole("button", { name: "More" })
    .click({ timeout: 3_000 });
  await page.getByRole("dialog", { name: "More" }).waitFor({ timeout: 3_000 });
}

async function seedWorld(hub: PaseoHub, page: Page, owner: Account) {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", orgName);
  await hub.grantOperator("owner");
  const slug = await slugOf(hub);
  const app = hub.primaryApplication();
  const daemon = await hub.connectProviderDaemon("owner", orgName);
  await app.query(
    `insert into interactive_session_profiles (id, organization_id, name, daemon_id, cwd, provider, status)
     select $1, organization_id, 'Gap workspace', id, '/workspace/acme', 'opencode', 'active'
     from daemons where slug = $2`,
    [randomUUID(), daemon],
  );
  const name = "gap-trigger";
  const editor = new OrganizationTriggers(page);
  await editor.open();
  await editor.startNew();
  await editor.configureManual({
    name,
    daemon,
    cwd: "/workspace/acme",
    agent: "opencode/gateway/vendor/model-v1",
    mode: "full-access",
    thinking: "low",
    prompt: "Handle the event.",
  });
  await editor.save(name);
  await hub.seedTriggerRun(name, { minutesAgo: 5, status: "succeeded" });
  await hub.seedTriggerRun(name, { minutesAgo: 9, status: "failed" });
  await app.query(
    `with target as (select id as organization_id from organization where name = $1)
     insert into provider_event_receipts
       (organization_id, provider, delivery_id, source, repo, payload, received_at, dropped_reason)
     select organization_id, 'github', gen_random_uuid()::text, 'github.issue_comment',
            'example/workspace', '{}'::jsonb, now() - n * interval '30 minutes', 'no_project_route'
     from target cross join generate_series(1, 3) n`,
    [orgName],
  );
  const ids = async (sql: string) => {
    const [row] = await app.query(sql, [name]);
    const id = row?.["id"];
    if (typeof id !== "string") throw new Error("fixture id unavailable");
    return id;
  };
  const triggerId = await ids("select id from organization_triggers where name = $1");
  const runId = await ids(
    "select id from trigger_runs where configured_trigger_name = $1 order by created_at desc limit 1",
  );
  return { origin: app.origin, base: `${app.origin}/o/${slug}`, triggerId, runId };
}

type World = Awaited<ReturnType<typeof seedWorld>>;

function memberVisible(world: World): Screen[] {
  const { base } = world;
  return [
    { group: "member-home", url: `${base}/home` },
    { group: "member-activity", url: `${base}/activity` },
    { group: "member-triggers", url: `${base}/triggers` },
    { group: "member-trigger-read", url: `${base}/triggers/${world.triggerId}` },
    {
      group: "member-trigger-edit",
      url: `${base}/triggers/${world.triggerId}/edit`,
      themes: ["light", "dark"],
      walk: "both",
    },
    { group: "member-daemons", url: `${base}/daemons` },
    { group: "member-sessions", url: `${base}/sessions` },
    {
      group: "member-session-profiles",
      url: `${base}/sessions/profiles`,
      themes: ["light", "dark"],
      walk: "both",
    },
    { group: "member-team", url: `${base}/settings/team` },
    {
      group: "member-api-keys",
      url: `${base}/settings/api-keys`,
      themes: ["light", "dark"],
      walk: "both",
    },
    { group: "member-usage", url: `${base}/settings/usage` },
    {
      group: "member-profile",
      url: `${base}/settings/profile`,
      themes: ["light", "dark"],
      walk: "both",
    },
    { group: "member-not-found", url: `${base}/nope`, themes: ["light", "dark"], walk: "both" },
  ];
}

function refusals(world: World): Screen[] {
  const both = { themes: ["light", "dark"], walk: "both" } as const;
  return [
    {
      group: "refusal-instance-operator",
      url: `${world.base}/settings/instance/operator`,
      ...both,
    },
    { group: "refusal-instance-apps", url: `${world.base}/settings/instance/apps`, ...both },
    { group: "refusal-legacy-apps", url: `${world.origin}/apps`, ...both },
    { group: "refusal-legacy-operator", url: `${world.origin}/operator`, ...both },
  ];
}

function ownerScreens(world: World, email: string): Screen[] {
  const { base } = world;
  const both = { themes: ["light", "dark"], walk: "both" } as const;
  return [
    { group: "owner-home", url: `${base}/home` },
    { group: "owner-activity", url: `${base}/activity` },
    { group: "owner-dropped", url: `${base}/activity?view=dropped` },
    { group: "owner-triggers", url: `${base}/triggers` },
    { group: "owner-trigger-read", url: `${base}/triggers/${world.triggerId}` },
    { group: "owner-trigger-edit", url: `${base}/triggers/${world.triggerId}/edit`, ...both },
    { group: "owner-run", url: `${base}/activity/${world.runId}` },
    { group: "owner-daemons", url: `${base}/daemons` },
    { group: "owner-connections", url: `${base}/connections` },
    { group: "owner-sessions", url: `${base}/sessions` },
    { group: "owner-new-session", url: `${base}/sessions/new` },
    { group: "owner-session-profiles", url: `${base}/sessions/profiles` },
    { group: "owner-team", url: `${base}/settings/team` },
    { group: "owner-api-keys", url: `${base}/settings/api-keys` },
    { group: "owner-usage", url: `${base}/settings/usage` },
    { group: "owner-profile", url: `${base}/settings/profile`, ...both },
    { group: "owner-instance-apps", url: `${base}/settings/instance/apps` },
    { group: "owner-instance-operator", url: `${base}/settings/instance/operator` },
    { group: "owner-not-found", url: `${base}/nope`, ...both },
    {
      group: "overlay-command-menu",
      url: `${base}/home`,
      walk: "none",
      prepare: (page) => openOverlay(page, "Search", "Command menu"),
    },
    {
      group: "overlay-account-menu",
      url: `${base}/home`,
      walk: "none",
      prepare: (page) => openAccountMenu(page, email),
    },
    {
      group: "overlay-more-sheet",
      url: `${base}/home`,
      sizes: ["320"],
      walk: "none",
      prepare: openMore,
    },
  ];
}

test.describe.configure({ timeout: 1_200_000 });
test.use({ billing: false, actionTimeout: 15_000, navigationTimeout: 30_000 });

test("owner screens in dark theme and open overlays", async ({ hub, page }) => {
  const owner = account("owner");
  const world = await seedWorld(hub, page, owner);
  page.setDefaultTimeout(8_000);
  await sweep(page, ownerScreens(world, owner.email));
  await record({ done: "owner-dark" });
});

test("member screens and refusal bodies in both themes", async ({ browser, hub, page }) => {
  const owner = account("owner");
  const member = account("member");
  const world = await seedWorld(hub, page, owner);
  await hub.addNewMember("owner", "member", member);
  const memberPage = await secondPage(browser, member, world.origin);
  await sweep(memberPage, refusals(world));
  await sweep(memberPage, memberVisible(world));
  await step("member-save-probe", async () => {
    await memberPage.emulateMedia({ colorScheme: "dark" });
    await memberPage.setViewportSize({ width: 1280, height: 800 });
    await visit(memberPage, `${world.base}/triggers/${world.triggerId}/edit`);
    await memberPage
      .getByRole("button", { name: "Save changes" })
      .first()
      .click({ timeout: 5_000 });
    await delay(2_500);
    await memberPage.screenshot({
      path: join(OUT, "member-save-probe-dark-1280.png"),
      fullPage: true,
    });
    const texts = await memberPage
      .locator('[role="alert"], [data-sonner-toast], main p')
      .allInnerTexts();
    await record({
      probe: "member-save",
      path: pathOf(memberPage.url()),
      texts: texts.filter(Boolean).slice(0, 8),
    });
  });
  await record({ done: "member-and-refusals" });
});

test("signed-out and no-organization screens in dark theme", async ({ hub, page }) => {
  const origin = hub.primaryApplication().origin;
  const both = { themes: ["light", "dark"], walk: "both" } as const;
  const click = (name: RegExp) => async (target: Page) => {
    await target
      .getByRole("button", { name })
      .or(target.getByRole("link", { name }))
      .first()
      .click({ timeout: 3_000 });
    await settle(target);
  };
  await sweep(
    page,
    [
      { group: "out-sign-in", url: origin, ...both },
      { group: "out-forgot", url: origin, ...both, prepare: click(/forgot/iu) },
      {
        group: "out-create",
        url: origin,
        ...both,
        prepare: click(/create (an )?account|sign up/iu),
      },
    ],
    ["dark"],
  );
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(origin);
  await hub.signUpAs("owner", account("lonely"));
  await sweep(page, [{ group: "no-org", url: origin, ...both }]);
  await record({ done: "signed-out" });
});

test.describe("billing on", () => {
  test.use({ billing: true });

  test("Billing, Team and Usage on Free, on a paid plan and as a member", async ({
    browser,
    hub,
    page,
  }) => {
    const owner = account("owner");
    const member = account("member");
    await hub.signUpAs("owner", owner);
    await hub.createOrganization("owner", orgName);
    const origin = hub.primaryApplication().origin;
    const base = `${origin}/o/${await slugOf(hub)}`;
    const themes = ["light", "dark"] as const;
    const both = { themes, walk: "both" } as const;
    const pages = (prefix: string): Screen[] => [
      { group: `${prefix}-billing`, url: `${base}/settings/billing`, ...both },
      { group: `${prefix}-team`, url: `${base}/settings/team`, ...both },
      { group: `${prefix}-usage`, url: `${base}/settings/usage` },
      { group: `${prefix}-home`, url: `${base}/home` },
    ];
    await sweep(
      page,
      [
        ...pages("free"),
        { group: "free-plan-picker", url: `${base}/settings/billing?plans=true`, ...both },
      ],
      themes,
    );
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`${base}/home`);
    await step("subscribe", async () => {
      await hub.subscribeToPlan("owner", "Pro");
      await hub.deliverSubscriptionWebhook("owner");
    });
    await sweep(page, pages("paid"), themes);
    await step("member", async () => {
      await hub.addNewMember("owner", "member", member);
      const memberPage = await secondPage(browser, member, origin);
      await sweep(
        memberPage,
        [
          { group: "member-billing", url: `${base}/settings/billing`, ...both },
          { group: "member-billing-team", url: `${base}/settings/team`, ...both },
        ],
        themes,
      );
    });
    await step("invite", async () => {
      await page.goto(`${base}/home`);
      await hub.inviteMember("owner", "gap-invited@example.com", "member");
      await sweep(
        page,
        [{ group: "paid-team-invited", url: `${base}/settings/team`, ...both }],
        themes,
      );
    });
    await record({ done: "billing" });
  });
});

async function enroll(hub: PaseoHub) {
  const app = hub.primaryApplication();
  const token = randomUUID();
  await app.query(
    `insert into daemon_enrollment_tokens (id, verifier, organization_id, expires_at, issued_by_cli_credential_id)
     select $1, $2, id, now() + interval '10 minutes', null from organization where name = $3`,
    [randomUUID(), createHash("sha256").update(token).digest("base64url"), orgName],
  );
  const daemon = TestDaemon.create(app.origin);
  await daemon.connect(await daemon.enroll(token, "devbox"));
  await app.query(
    `insert into interactive_session_profiles (id, organization_id, name, daemon_id, cwd, provider, status)
     select $1, id, 'Web on devbox', $2, '/workspace/web', 'opencode', 'active'
     from organization where name = $3`,
    [randomUUID(), daemon.daemonId, orgName],
  );
  return daemon;
}

async function snap(page: Page, group: string, walk: Walk = "both") {
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const size of SIZES) {
      await step(`${group}:${theme}:${size.label}`, async () => {
        await page.setViewportSize({ width: size.width, height: size.height });
        await delay(400);
        await capture(page, { group, theme, size, walk: walkFor(walk, size) });
      });
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 800 });
}

function assistant(daemon: TestDaemon, agent: string, text: string) {
  daemon.emitTimeline(agent, { type: "assistant_message", text: text + " ".repeat(64) });
}

test("live session page in both themes at 1280 and 320", async ({ browser, hub, page }) => {
  const owner = account("owner");
  const viewer = account("viewer");
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", orgName);
  const origin = hub.primaryApplication().origin;
  const base = `${origin}/o/${await slugOf(hub)}`;
  await hub.addNewMember("owner", "viewer", viewer);
  const daemon = await enroll(hub);
  page.setDefaultTimeout(10_000);
  const themes = ["light", "dark"] as const;
  try {
    await sweep(
      page,
      [
        { group: "sess-list-empty", url: `${base}/sessions`, themes },
        { group: "sess-new", url: `${base}/sessions/new`, themes, walk: "both" },
        { group: "sess-profiles", url: `${base}/sessions/profiles`, themes, walk: "both" },
      ],
      themes,
    );
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${base}/sessions/new`);
    await page.getByRole("combobox", { name: "Add a participant" }).click();
    await page.getByRole("option", { name: viewer.name }).click();
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("textbox", { name: "First message" }).fill("Inspect the login flow");
    await page.getByRole("button", { name: "Start session", exact: true }).click();
    await page.waitForURL(/\/sessions\/[a-f0-9-]{36}$/u);
    await page.getByText("Delivered", { exact: true }).first().waitFor();
    const sessionUrl = page.url();
    const sessionId = new URL(sessionUrl).pathname.split("/").at(-1);
    const agent = `agent-isession:${sessionId}:1`;
    const [first] = await hub
      .primaryApplication()
      .query("select id from interactive_session_commands where session_id = $1 and ordinal = 1", [
        sessionId,
      ]);
    const firstId = String(first?.["id"]);
    await snap(page, "live-starting");
    daemon.emitTimeline(agent, {
      type: "user_message",
      messageId: firstId,
      text: "Inspect the login flow",
    });
    daemon.emitTimeline(agent, {
      type: "tool_call",
      callId: "t1",
      name: "read_file",
      status: "completed",
    });
    const reply =
      "The login flow keeps the expired token after a redirect. I am tracing where the session is restored.";
    assistant(daemon, agent, reply);
    await page.getByText(reply, { exact: true }).waitFor();
    daemon.emitTimeline(agent, {
      type: "tool_call",
      callId: "t2",
      name: "run_command_with_a_rather_long_tool_name_to_check_wrapping",
      status: "running",
    });
    await snap(page, "live-working");
    assistant(daemon, agent, "x".repeat(1024));
    assistant(
      daemon,
      agent,
      "src/auth/session/restore/with/a/deeply/nested/path/that/never/breaks/".repeat(6),
    );
    await delay(800);
    await snap(page, "live-long-text");
    await page
      .getByRole("textbox", { name: "Message" })
      .fill("Look at the parser next, and then summarise what you find in two short paragraphs.");
    await snap(page, "live-composer-filled", "both");
    await step("stop-dialog", async () => {
      await page.getByRole("button", { name: "Stop", exact: true }).click();
      await page.getByRole("alertdialog").waitFor();
      await snap(page, "live-stop-dialog");
      await page
        .getByRole("alertdialog")
        .getByRole("button", { name: "Stop agent", exact: true })
        .click();
      await page.getByRole("button", { name: "Send", exact: true }).waitFor();
      await snap(page, "live-stopped");
    });
    await step("viewer", async () => {
      const viewerPage = await secondPage(browser, viewer, origin);
      await viewerPage.goto(sessionUrl);
      await viewerPage.getByText("View only. A controller can send messages.").waitFor();
      await snap(viewerPage, "live-viewer");
    });
    await step("offline", async () => {
      await daemon.disconnect();
      await page.getByText(/Your messages are kept/u).waitFor();
      await snap(page, "live-offline");
    });
    await sweep(page, [{ group: "sess-list-after", url: `${base}/sessions`, themes }], themes);
    await record({ done: "sessions" });
  } finally {
    await daemon.disconnect();
  }
});
