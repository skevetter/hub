import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test as browserTest } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

const test = browserTest.extend<{ sessionRuntime: void }>({
  sessionRuntime: [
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

const OUT = process.env["TABLE_SHOTS_DIR"] ?? "/tmp/hub-ui/tables";
const organization = "Acme Tables";
const owner = {
  name: "Table Owner",
  email: "table-owner@example.com",
  password: "table-owner-password",
};
const member = {
  name: "Table Member",
  email: "table-member@example.com",
  password: "table-member-password",
};
const WIDTHS = [1280, 320] as const;

test.setTimeout(600_000);

test("every DataTable page at 1280 and 320", async ({ hub, page }) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", organization);
  await hub.grantOperator("owner");
  const daemon = await hub.connectProviderDaemon("owner", organization);
  const app = hub.primaryApplication();

  const trigger = "audit-trigger";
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
  await editor.allowManualActor(owner.email);
  await editor.save(trigger);
  await editor.openReadView(trigger);
  const triggerUrl = page.url();
  await page.getByRole("button", { name: "Create webhook key" }).click();
  const keyForm = page.getByRole("dialog", { name: "Create webhook key" });
  await keyForm.getByLabel("Actor").fill("ci-bot");
  await keyForm.getByRole("button", { name: "Create webhook key" }).click();
  const reveal = page.getByRole("dialog", { name: "Copy your webhook key" });
  await expect(reveal).toBeVisible();
  await reveal.getByRole("button", { name: "Done" }).click();
  await expect(reveal).toHaveCount(0);

  await hub.seedTriggerRun(trigger, { minutesAgo: 5, status: "succeeded" });
  await hub.seedTriggerRun(trigger, { minutesAgo: 9, status: "failed" });
  const [run] = await app.query(
    "select id from trigger_runs where configured_trigger_name = $1 order by created_at desc limit 1",
    [trigger],
  );
  const runId = run?.["id"];
  if (typeof runId !== "string") throw new Error("run missing");
  await app.query(
    `with target as (select id as organization_id from organization where name = $1)
     insert into provider_event_receipts
       (organization_id, provider, delivery_id, source, repo, payload, received_at, dropped_reason)
     select organization_id, 'github', gen_random_uuid()::text, 'github.issue_comment',
            'example/workspace', '{}'::jsonb, now() - n * interval '30 minutes', 'no_project_route'
     from target cross join generate_series(1, 3) n`,
    [organization],
  );
  const profile = randomUUID();
  await app.query(
    `insert into interactive_session_profiles (id, organization_id, name, daemon_id, cwd, provider, status)
     select $1, organization_id, 'Audit workspace', id, '/workspace/acme', 'opencode', 'active'
     from daemons where slug = $2`,
    [profile, daemon],
  );
  const session = randomUUID();
  await app.query(
    `insert into interactive_sessions
       (id, organization_id, profile_id, profile_version, launch, daemon_id, title, state,
        started_by_user_id, start_idempotency_key, start_request_hash)
     select $1, profile.organization_id, profile.id, profile.version,
       jsonb_build_object('daemonId', profile.daemon_id, 'cwd', profile.cwd, 'worktree', null,
         'provider', profile.provider, 'model', null, 'mode', null, 'thinkingOptionId', null,
         'providerOptions', '{}'::jsonb),
       profile.daemon_id, 'Review the queue', 'idle', "user".id, $2, 'table-shots'
     from interactive_session_profiles profile
     join organization on organization.id = profile.organization_id
     cross join "user" where organization.name = $3 and "user".email = $4`,
    [session, randomUUID(), organization, owner.email],
  );
  await app.query(
    `insert into interactive_session_participants (session_id, organization_id, user_id, role)
     select id, organization_id, started_by_user_id, 'controller' from interactive_sessions where id = $1`,
    [session],
  );
  await hub.createRunApiKey("owner");
  await hub.addNewMember("owner", "member", member);
  await hub.inviteMember("owner", "pending-invitee@example.com", "member");

  const base = triggerUrl.replace(/\/triggers\/.*$/u, "");
  const screens: Record<string, string> = {
    activity: "activity",
    "activity-dropped": "activity?view=dropped",
    triggers: "triggers",
    "trigger-read": triggerUrl.slice(base.length + 1),
    run: `activity/${runId}`,
    team: "settings/team",
    usage: "settings/usage",
    "api-keys": "settings/api-keys",
    daemons: "daemons",
    sessions: "sessions",
    "session-profiles": "sessions/profiles",
    operator: "settings/instance/operator",
  };
  await mkdir(OUT, { recursive: true });
  const hashes: Record<string, string> = {};
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    for (const [name, path] of Object.entries(screens)) {
      await page.goto(`${base}/${path}`);
      await settle(page);
      const file = `${name}-${width}.png`;
      const png = await page.screenshot({ fullPage: true, animations: "disabled" });
      await writeFile(join(OUT, file), png);
      hashes[file] = createHash("sha256").update(png).digest("hex");
      const tables = await page.locator("table").count();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      process.stdout.write(
        `TABLESHOT ${JSON.stringify({ file, tables, overflow, hash: hashes[file] })}\n`,
      );
    }
  }
  await writeFile(join(OUT, "hashes.json"), JSON.stringify(hashes, null, 2));
});

async function settle(page: Page): Promise<void> {
  await page.getByRole("heading", { level: 1 }).first().waitFor({ timeout: 15_000 });
  await page.waitForLoadState("networkidle");
  await page.addStyleTag({
    content:
      "*, *::before, *::after { transition: none !important; animation: none !important; caret-color: transparent !important; } nav[aria-label='Quick navigation'] { display: none !important; }",
  });
  await page.evaluate(() => {
    const volatile = /[0-9a-f]{4,}/giu;
    const relative =
      /\b(?:\d+ (?:second|minute|hour|day|week|month)s? ago|now|yesterday|in \d+ \w+)\b/giu;
    const clean = (text: string) =>
      text
        .replace(relative, "1 minute ago")
        .replace(volatile, (hex) => "a".repeat(hex.length))
        .replace(/\d/gu, "0");
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      node.nodeValue = clean(node.nodeValue ?? "");
    }
    for (const field of document.querySelectorAll("input, textarea")) {
      if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
        field.value = clean(field.value);
      }
    }
  });
}
