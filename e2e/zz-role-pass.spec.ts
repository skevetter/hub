import { AxeBuilder } from "@axe-core/playwright";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import auditConsole from "node:console";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test as browserTest } from "./app.js";
import type { PaseoHub } from "./helpers/hub.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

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

const accounts = {
  owner: {
    name: "Audit Owner",
    email: "audit-owner@example.com",
    password: "audit-owner-password",
  },
  member: {
    name: "Audit Member",
    email: "audit-member@example.com",
    password: "audit-member-password",
  },
  operator: {
    name: "Audit Operator",
    email: "audit-operator@example.com",
    password: "audit-operator-password",
  },
};
const organization = "Audit Org";
const trigger = "audit-trigger";
const conditions = [
  { condition: "100%", viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
  { condition: "200%", viewport: { width: 640, height: 400 }, deviceScaleFactor: 2 },
  { condition: "400%", viewport: { width: 320, height: 256 }, deviceScaleFactor: 4 },
] as const;
const timeout = 2_000;
const interactive =
  'a,button,input,select,textarea,[role="menuitem"],[role="tab"],[role="link"],[role="button"],[tabindex="0"]';
const raw =
  /\b(?:TypeError|ReferenceError|SyntaxError|Internal Server Error|[45]\d{2} (?:Bad Request|Forbidden|Unauthorized|Not Found)|(?:ERR|SQLSTATE)_[A-Z_]+|Cannot (?:read|access) properties|Unexpected token|Request failed with status)\b|\bError:/iu;
const failure =
  /\b(?:error|failed|something went wrong|could(?:n't| not)|unavailable|not found)\b/iu;
const refusal =
  /\b(?:permission|access denied|not authorized|only (?:owners|admins|operators)|operator access|ask (?:an?|the) )\b/iu;
const memberProbes: Record<string, string[]> = {
  home: ["New trigger", "New session", "Connect a daemon"],
  triggers: ["New trigger", "Create trigger"],
  "trigger-read": ["Edit"],
  daemons: ["Connect a daemon", "Add daemon"],
  sessions: ["New session"],
  team: ["Invite member", "API keys", "Billing"],
  "api-keys": ["Create API key"],
  billing: ["View plans", "Change plan"],
};

type Role = keyof typeof accounts;
type Condition = (typeof conditions)[number];
interface Screen {
  route: string;
  url: string;
}
type Finding = Record<string, unknown>;
interface Setup {
  origin: string;
  base?: string;
  triggerId?: string;
  runId?: string;
  seeded: string[];
  missing: string[];
}
interface Audit {
  screens: number;
  errors: number;
  deadline: number;
}
type Visit = Screen & { role: Role; condition: Condition };

interface FocusBaseline {
  style: (element: Element) => string;
  controls: Element[];
  elements: Map<Element, number>;
  baseline: Map<Element, string>;
}

declare global {
  interface Window {
    rolePassFocus?: FocusBaseline;
  }
}

function safeText(value: string, length = 100) {
  return value
    .split(/\r?\n/u, 1)
    .join("")
    .replace(/(?:https?:\/\/|\/(?:invite|verify|reset-password)\/)\S+/giu, "[url]")
    .replace(
      /\b(?:cookie|token|password|secret|authorization|api[_ -]?key)\s*[:=]\s*.+/giu,
      "[redacted]",
    )
    .replace(/\bBearer\s+\S+|[a-z\d_+/=-]{24,}/giu, "[redacted]")
    .trim()
    .slice(0, length);
}

function log(finding: Finding, keyboard?: Awaited<ReturnType<typeof tabAudit>>) {
  if (keyboard) finding["keyboard"] = keyboard;
  const encode = () => JSON.stringify(finding);
  const arrays = Object.values(finding).filter(Array.isArray);
  let line = encode();
  if (keyboard && Buffer.byteLength(line) > 1_980) {
    keyboard.names = keyboard.names.map(([role, name]) => [role.slice(0, 12), name.slice(0, 13)]);
    finding["truncated"] = true;
    line = encode();
  }
  while (Buffer.byteLength(line) > 1_980) {
    const longest = arrays.sort((a, b) => b.length - a.length)[0];
    if (!longest?.length) break;
    longest.pop();
    finding["truncated"] = true;
    line = encode();
  }
  if (Buffer.byteLength(line) > 1_980 && keyboard) {
    keyboard.names = keyboard.names.map(([role]) => [role, ""]);
    line = encode();
  }
  auditConsole.log(`ROLEPASS ${line}`);
}

async function step<T>(audit: Audit, where: string, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    audit.errors++;
    const message = error instanceof Error ? error.message : String(error);
    log({ error: safeText(message.replaceAll(/\r?\n/gu, " | "), 500), where });
    return undefined;
  }
}

async function seed(audit: Audit, name: string, setup: Setup, run: () => Promise<void>) {
  const success = await step(audit, `seed:${name}`, async () => {
    await run();
    return true;
  });
  (success ? setup.seeded : setup.missing).push(name);
  return success;
}

async function requiredId(hub: PaseoHub, sql: string, params: string[]) {
  const [row] = await hub.primaryApplication().query(sql, params);
  const id = row?.["id"];
  if (typeof id !== "string") throw new Error("Fixture row unavailable");
  return id;
}

async function seedWorkflow(page: Page, daemon: string) {
  const editor = new OrganizationTriggers(page);
  await editor.open();
  await editor.startNew();
  await editor.configureManual({
    name: trigger,
    daemon,
    cwd: "/workspace/acme",
    agent: "opencode/gateway/vendor/model-v1",
    mode: "full-access",
    thinking: "low",
    prompt: "Handle the event.",
  });
  await editor.save(trigger);
}

async function seedContent(audit: Audit, setup: Setup, hub: PaseoHub, page: Page) {
  const daemon = await step(audit, "seed:daemon", () =>
    hub.connectProviderDaemon("owner", organization),
  );
  if (daemon === undefined) {
    setup.missing.push("daemon", "trigger", "run", "session-profile");
    return;
  }
  setup.seeded.push("daemon");
  await seed(audit, "session-profile", setup, async () => {
    const rows = await hub.primaryApplication().query(
      `insert into interactive_session_profiles (id, organization_id, name, daemon_id, cwd, provider, status)
       select $1, organization_id, 'Audit workspace', id, '/workspace/acme', 'opencode', 'active'
       from daemons where slug = $2 returning id`,
      [randomUUID(), daemon],
    );
    if (rows.length !== 1) throw new Error("Session profile unavailable");
  });
  const saved = await seed(audit, "trigger", setup, async () => {
    await seedWorkflow(page, daemon);
    setup.triggerId = await requiredId(
      hub,
      "select id from organization_triggers where name = $1",
      [trigger],
    );
  });
  if (!saved) {
    setup.missing.push("run");
    return;
  }
  await seed(audit, "run", setup, async () => {
    await hub.seedTriggerRun(trigger, { minutesAgo: 1, status: "succeeded" });
    setup.runId = await requiredId(
      hub,
      "select id from trigger_runs where configured_trigger_name = $1",
      [trigger],
    );
  });
}

async function seedAccounts(audit: Audit, setup: Setup, hub: PaseoHub) {
  const created = await seed(audit, "owner-and-org", setup, async () => {
    await hub.signUpAs("owner", accounts.owner);
    await hub.createOrganization("owner", organization);
    const slug = await requiredId(hub, "select slug as id from organization where name = $1", [
      organization,
    ]);
    setup.base = `${setup.origin}/o/${slug}`;
  });
  if (!created) return;
  await seed(audit, "member", setup, () => hub.addNewMember("owner", "member", accounts.member));
  await seed(audit, "operator", setup, async () => {
    await hub.addNewMember("owner", "operator", accounts.operator);
    await hub.grantOperator("operator");
  });
}

async function signIn(page: Page, role: Role, setup: Setup) {
  const account = accounts[role];
  await page.goto(setup.origin, { timeout: 10_000 });
  const form = page.getByRole("form", { name: "Sign in" });
  await form.getByLabel("Email").fill(account.email);
  await form.getByLabel("Password").fill(account.password);
  await form.getByRole("button", { name: "Sign in", exact: true }).click();
  await form.waitFor({ state: "hidden", timeout: 8_000 });
  const choose = page
    .getByRole("list", { name: "Organizations" })
    .getByRole("button", { name: organization });
  await settle(page);
  if (await choose.isVisible()) await choose.click({ timeout });
  await page
    .getByRole("navigation", { name: "Organization", exact: true })
    .waitFor({ timeout: 5_000 });
}

function screens(setup: Setup, base: string, role: Role): Screen[] {
  const paths = {
    home: "home",
    activity: "activity",
    "activity-dropped": "activity?view=dropped",
    triggers: "triggers",
    daemons: "daemons",
    sessions: "sessions",
    "new-session": "sessions/new",
    team: "settings/team",
    "api-keys": "settings/api-keys",
    usage: "settings/usage",
    billing: "settings/billing",
    apps: "settings/instance/apps",
  };
  const result = Object.entries(paths).map(([route, path]) => ({ route, url: `${base}/${path}` }));
  if (setup.triggerId)
    result.push({ route: "trigger-read", url: `${base}/triggers/${setup.triggerId}` });
  if (setup.runId) result.push({ route: "run", url: `${base}/activity/${setup.runId}` });
  if (role !== "owner")
    result.push({ route: "instance-operator", url: `${base}/settings/instance/operator` });
  if (role === "member") {
    result.push({ route: "legacy-apps", url: `${setup.origin}/apps` });
    result.push({ route: "legacy-operator", url: `${setup.origin}/operator` });
  }
  return result;
}

async function settle(page: Page) {
  await Promise.race([
    page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined),
    delay(5_000, undefined, { ref: false }),
  ]);
}

async function navigate(page: Page, url: string) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 8_000 });
  await settle(page);
}

function finalUrl(url: string) {
  const { origin, pathname, searchParams } = new URL(url);
  const view = searchParams.get("view") === "dropped" ? "?view=dropped" : "";
  const publicPath =
    /^(?:\/(?:apps|operator)?|\/o\/audit-org(?:\/[a-z-]+)*(?:\/[0-9a-f-]{36})?)\/?$/u;
  return `${origin}${publicPath.test(pathname) ? pathname : "/[redacted]"}${view}`.slice(0, 200);
}

async function layout(page: Page, zoomed: boolean) {
  const result = await page.evaluate((includeElements) => {
    const selector = (element: Element) => {
      if (element.id) return `#${CSS.escape(element.id)}`;
      const slot = element.getAttribute("data-slot");
      if (slot) return `${element.localName}[data-slot="${CSS.escape(slot)}"]`;
      const parent = element.parentElement;
      const index = parent ? Array.from(parent.children).indexOf(element) + 1 : 1;
      return `${parent?.localName ?? "html"} > ${element.localName}:nth-child(${index})`;
    };
    const scroller = document.scrollingElement;
    const width = scroller?.clientWidth ?? window.innerWidth;
    const elements = Array.from(document.querySelectorAll("body *"));
    const measured = elements.map((element) => ({ element, box: element.getBoundingClientRect() }));
    const outside = measured.filter(
      ({ box }) => box.width > 0 && (box.right > width || box.left < 0),
    );
    outside.sort((a, b) => b.box.width - a.box.width);
    const clipped = includeElements
      ? elements.filter(
          (el) =>
            el.getClientRects().length > 0 &&
            el.scrollWidth > el.clientWidth &&
            getComputedStyle(el).overflowX === "hidden",
        )
      : [];
    const headings = Array.from(document.querySelectorAll("h1"));
    const widest = outside[0];
    return {
      h1: headings.slice(0, 3).map((node) => node.innerText.trim()),
      h1Count: headings.length,
      horizontalOverflow: (scroller?.scrollWidth ?? width) > width,
      widestOffender: widest ? selector(widest.element) : null,
      outsideCount: includeElements ? outside.length : null,
      outside: includeElements ? outside.slice(0, 4).map(({ element }) => selector(element)) : [],
      clippedCount: includeElements ? clipped.length : null,
      clipped: clipped.slice(0, 4).map(selector),
    };
  }, zoomed);
  return {
    ...result,
    h1: result.h1.map((label) => safeText(label, 65)),
    widestOffender: result.widestOffender && safeText(result.widestOffender, 65),
    outside: result.outside.map((selector) => safeText(selector, 65)),
    clipped: result.clipped.map((selector) => safeText(selector, 65)),
  };
}

async function axe(page: Page) {
  const result = await Promise.race([
    new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze(),
    delay(10_000, undefined, { ref: false }),
  ]);
  if (result === undefined) throw new Error("Axe exceeded 10 seconds");
  return result.violations
    .filter(({ impact }) => impact === "serious" || impact === "critical")
    .map(({ id, nodes }) => [
      `${id}:${nodes.length}`,
      safeText(String(nodes[0]?.target[0] ?? ""), 72),
    ]);
}

async function visibleErrors(page: Page) {
  const scopes = page.locator(
    'h1, [role="alert"], [data-sonner-toast], [role="dialog"] p, main p, main pre',
  );
  const messages = await scopes.evaluateAll((nodes) =>
    nodes.filter((node) => node.getClientRects().length > 0).map((node) => node.textContent ?? ""),
  );
  return {
    rawError: messages.some((message) => raw.test(message)),
    unexpected: messages.filter(
      (message) => raw.test(message) || (failure.test(message) && !refusal.test(message)),
    ),
  };
}

async function probe(page: Page, visit: Visit, name: string) {
  const control = page
    .getByRole("button", { name, exact: true })
    .or(page.getByRole("link", { name, exact: true }))
    .filter({ visible: true })
    .first();
  if (!(await control.isVisible()) || !(await control.isEnabled({ timeout }))) return null;
  const before = await visibleErrors(page);
  await control.click({ timeout });
  await settle(page);
  const after = await visibleErrors(page);
  const found = after.unexpected.find((message) => !before.unexpected.includes(message));
  await navigate(page, visit.url);
  return found ? [name, safeText(found, 80)] : null;
}

async function probes(audit: Audit, page: Page, visit: Visit, where: string) {
  const findings: string[][] = [];
  for (const name of memberProbes[visit.route] ?? []) {
    const result = await step(audit, `${where}:probe:${name}`, async () => {
      try {
        return await probe(page, visit, name);
      } catch (error) {
        await step(audit, `${where}:probe-reset`, () => navigate(page, visit.url));
        throw error;
      }
    });
    if (result) findings.push(result);
  }
  return findings;
}

function keyboardBaseline(selector: string) {
  const style = (element: Element) => {
    const css = getComputedStyle(element);
    const outline = css.outlineStyle === "none" ? "" : `${css.outlineWidth} ${css.outlineColor}`;
    return [
      outline,
      css.boxShadow,
      css.backgroundColor,
      css.borderColor,
      css.borderStyle,
      css.borderWidth,
    ].join("|");
  };
  const visitable = (element: Element) => {
    const css = getComputedStyle(element);
    return (
      element.getClientRects().length > 0 &&
      css.visibility === "visible" &&
      element.closest('[aria-hidden="true"],[inert],:disabled,[aria-disabled="true"]') === null
    );
  };
  const controls = Array.from(document.querySelectorAll(selector)).filter(visitable);
  const elements = new Map(controls.map((element, index) => [element, index + 1]));
  window.rolePassFocus = {
    style,
    controls,
    elements,
    baseline: new Map(controls.map((el) => [el, style(el)])),
  };
}

async function focused(page: Page) {
  return page.evaluate(() => {
    const state = window.rolePassFocus;
    if (!state) throw new Error("Focus baseline unavailable");
    const node = document.activeElement;
    if (!node || node === document.body) return { id: 0, flags: 0 };
    if (!state.elements.has(node)) state.elements.set(node, state.elements.size + 1);
    const rect = node.getBoundingClientRect();
    const blurred = state.baseline.get(node);
    const indicator = blurred !== undefined && state.style(node) !== blurred;
    const inViewport = [
      rect.width > 0,
      rect.height > 0,
      rect.left >= 0,
      rect.top >= 0,
      rect.right <= innerWidth,
      rect.bottom <= innerHeight,
    ].every(Boolean);
    return { id: state.elements.get(node) ?? 0, flags: Number(indicator) + 2 * Number(inViewport) };
  });
}

async function focusName(page: Page) {
  const snapshot = await page.locator(":focus").ariaSnapshot({ timeout: 500 });
  const match = /^\s*-\s+(\S+?)(?=\s|:|$)(?:\s+"((?:\\.|[^"\\])*)")?/u.exec(snapshot);
  return [safeText(match?.[1] ?? "unknown", 16), safeText(match?.[2] ?? "", 26)] as const;
}

async function missedControls(page: Page, visited: Set<number>) {
  return page.evaluate(
    (ids) => {
      const state = window.rolePassFocus;
      if (!state) throw new Error("Focus baseline unavailable");
      const seen = new Set(ids);
      return state.controls
        .filter((element) => !seen.has(state.elements.get(element) ?? 0))
        .map(
          (element) =>
            `${element.getAttribute("role") ?? element.localName}: ${element.getAttribute("aria-label") ?? element.textContent ?? ""}`,
        );
    },
    [...visited],
  );
}

function firstTrap(sequence: number[]) {
  const index = sequence.findIndex(
    (id, offset) => id > 0 && sequence[offset - 1] === id && sequence[offset - 2] === id,
  );
  return index < 0 ? null : index + 1;
}

async function tabAudit(audit: Audit, page: Page, where: string) {
  await page.evaluate(keyboardBaseline, interactive);
  const stops: number[][] = [];
  const names: (readonly [string, string])[] = [];
  const observed = new Map<number, number>();
  const sequence: number[] = [];
  for (let index = 1; index <= 80; index++) {
    await page.keyboard.press("Tab");
    const { id, flags } = await focused(page);
    sequence.push(id);
    if (index > 40) continue;
    if (!observed.has(id)) {
      const name =
        id === 0
          ? (["none", ""] as const)
          : await step(audit, `${where}:tab:${index}:name`, () => focusName(page));
      observed.set(id, names.length);
      names.push(name ?? ["unknown", ""]);
    }
    stops.push([observed.get(id) ?? 0, flags]);
  }
  const missed = await missedControls(page, new Set(sequence));
  return {
    stops,
    names,
    trapAt: firstTrap(sequence),
    firstNotSkip: !/^skip\b/iu.test(names[0]?.[1] ?? ""),
    missedCount: missed.length,
    missed: missed.slice(0, 6).map((label) => safeText(label, 40)),
  };
}

function watch(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && consoleErrors.length < 4)
      consoleErrors.push(safeText(message.text()));
  });
  page.on("pageerror", (error) => {
    if (pageErrors.length < 4) pageErrors.push(safeText(error.message));
  });
  return { consoleErrors, pageErrors };
}

async function inspect(audit: Audit, page: Page, visit: Visit, errors: ReturnType<typeof watch>) {
  const { role, route, condition } = visit;
  const where = `${role}:${route}:${condition.condition}`;
  errors.consoleErrors.length = 0;
  errors.pageErrors.length = 0;
  const result: Finding = { role, route, condition: condition.condition };
  let keyboard: Awaited<ReturnType<typeof tabAudit>> | undefined;
  const opened = await step(audit, `${where}:navigate`, async () => {
    await navigate(page, visit.url);
    return true;
  });
  if (opened) {
    result["finalUrl"] = finalUrl(page.url());
    Object.assign(
      result,
      await step(audit, `${where}:layout`, () => layout(page, condition.deviceScaleFactor > 1)),
    );
    result["axe"] = await step(audit, `${where}:axe`, () => axe(page));
    result["rawError"] = (
      await step(audit, `${where}:raw-error`, () => visibleErrors(page))
    )?.rawError;
    if (condition.deviceScaleFactor === 1) {
      keyboard = await step(audit, `${where}:keyboard`, () => tabAudit(audit, page, where));
    }
    if (role === "member") result["memberActionErrors"] = await probes(audit, page, visit, where);
  }
  log(
    {
      ...result,
      consoleErrors: errors.consoleErrors.slice(),
      pageErrors: errors.pageErrors.slice(),
    },
    keyboard,
  );
  audit.screens++;
}

async function commandMenu(page: Page) {
  const menu = page.getByRole("dialog", { name: "Command menu" });
  await page.keyboard.press("Control+k");
  await menu.waitFor({ state: "visible", timeout });
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden", timeout });
  return true;
}

async function openAccount(page: Page, role: Role) {
  const accountButton = page.getByRole("button", { name: accounts[role].email });
  for (let index = 0; index < 40; index++) {
    await page.keyboard.press("Tab");
    if (!(await accountButton.and(page.locator(":focus")).count())) continue;
    await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: "Sign out" }).waitFor({ state: "visible", timeout });
    return accountButton;
  }
  throw new Error("Account trigger not reached by Tab");
}

async function accountEscape(page: Page, role: Role) {
  const account = await openAccount(page, role);
  await page.keyboard.press("Escape");
  await page.getByRole("menuitem", { name: "Sign out" }).waitFor({ state: "hidden", timeout });
  return (await account.and(page.locator(":focus")).count()) === 1;
}

async function backAfterSignOut(page: Page, role: Role, home: string) {
  await navigate(page, home.replace(/\/home$/u, "/activity"));
  await openAccount(page, role);
  const signOut = page.getByRole("menuitem", { name: "Sign out", exact: true });
  for (let index = 0; index < 20 && !(await signOut.and(page.locator(":focus")).count()); index++) {
    await page.keyboard.press("ArrowDown");
  }
  if (!(await signOut.and(page.locator(":focus")).count()))
    throw new Error("Sign out not reached by keyboard");
  await page.keyboard.press("Enter");
  const form = page.getByRole("form", { name: "Sign in" });
  await form.waitFor({ state: "visible", timeout: 5_000 });
  await page.goBack({ waitUntil: "domcontentloaded", timeout: 5_000 });
  await settle(page);
  return (
    (await form.isVisible()) &&
    !(await page.getByRole("navigation", { name: "Organization", exact: true }).isVisible())
  );
}

async function keyboardActions(audit: Audit, page: Page, role: Role, base: string) {
  const home = `${base}/home`;
  const findings: Finding = {};
  const actions = {
    commandEscape: () => commandMenu(page),
    accountEscape: () => accountEscape(page, role),
    backAfterSignOutSafe: () => backAfterSignOut(page, role, home),
  };
  for (const [name, action] of Object.entries(actions)) {
    findings[name] =
      (await step(audit, `${role}:keyboard:${name}`, async () => {
        await navigate(page, home);
        return action();
      })) ?? false;
  }
  return findings;
}

async function inspectCondition(
  audit: Audit,
  page: Page,
  options: {
    role: Role;
    condition: Condition;
    screens: Screen[];
  },
) {
  const errors = watch(page);
  for (const screen of options.screens) {
    if (Date.now() > audit.deadline) return;
    const visit = { ...screen, ...options };
    await step(audit, `${visit.role}:${visit.route}:${visit.condition.condition}`, () =>
      inspect(audit, page, visit, errors),
    );
  }
}

async function inspectRole(
  audit: Audit,
  browser: Browser,
  owner: Page,
  options: {
    role: Role;
    setup: Setup;
    base: string;
  },
) {
  const { role, setup, base } = options;
  const routes = screens(setup, base, role);
  const contexts: BrowserContext[] = [];
  try {
    const desktop =
      role === "owner"
        ? owner
        : await (await auditContext(browser, conditions[0], contexts)).newPage();
    desktop.setDefaultTimeout(5_000);
    if (role !== "owner") await signIn(desktop, role, setup);
    const storageState = await desktop.context().storageState();
    for (const condition of conditions) {
      if (Date.now() > audit.deadline) break;
      await step(audit, `${role}:${condition.condition}`, async () => {
        const page =
          condition.deviceScaleFactor === 1
            ? desktop
            : await (await auditContext(browser, condition, contexts, storageState)).newPage();
        await inspectCondition(audit, page, { role, condition, screens: routes });
      });
    }
    if (Date.now() > audit.deadline) return undefined;
    return await keyboardActions(audit, desktop, role, base);
  } finally {
    for (const context of contexts) {
      await step(audit, `${role}:close-context`, () => context.close());
    }
  }
}

async function auditContext(
  browser: Browser,
  condition: Condition,
  contexts: BrowserContext[],
  storageState?: Awaited<ReturnType<BrowserContext["storageState"]>>,
) {
  const { viewport, deviceScaleFactor } = condition;
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor,
    colorScheme: "light",
    ...(storageState === undefined ? {} : { storageState }),
  });
  contexts.push(context);
  return context;
}

test.describe.configure({ timeout: 900_000 });
test.use({
  billing: false,
  actionTimeout: 15_000,
  navigationTimeout: 30_000,
  colorScheme: "light",
  viewport: conditions[0].viewport,
  deviceScaleFactor: 1,
});

test("print role, zoom and keyboard audit findings", async ({ browser, hub, page }) => {
  test.setTimeout(900_000);
  const audit: Audit = { screens: 0, errors: 0, deadline: Date.now() + 635_000 };
  const setup: Setup = { origin: hub.primaryApplication().origin, seeded: [], missing: [] };
  const keyboard: Finding = {};
  try {
    await seedAccounts(audit, setup, hub);
    const base = setup.base;
    if (base === undefined) return;
    await seedContent(audit, setup, hub, page);
    for (const role of ["owner", "member", "operator"] as const) {
      if (Date.now() > audit.deadline) break;
      if (role !== "owner" && !setup.seeded.includes(role)) continue;
      keyboard[role] = await step(audit, `${role}:audit`, () =>
        inspectRole(audit, browser, page, { role, setup, base }),
      );
    }
  } finally {
    log({
      summary: true,
      screens: audit.screens,
      errors: audit.errors,
      seeded: setup.seeded,
      missing: setup.missing,
      keyboard,
      deadlineReached: Date.now() > audit.deadline,
    });
  }
});
