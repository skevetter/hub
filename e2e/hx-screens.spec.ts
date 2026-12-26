import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test as browserTest } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

/**
 * Captures every organization screen at desktop and phone width with seeded records. It only
 * runs when HX_SHOTS names a directory, so the ordinary suite does not pay for it.
 */
const SHOTS = process.env["HX_SHOTS"];

const test = browserTest.extend<{ sessionRuntime: void }>({
  sessionRuntime: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright reads a fixture's dependencies from this pattern
    async ({}, run) => {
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

const owner = {
  name: "Ada Park",
  email: "ada@example.com",
  password: "ada-example-password",
};

test.describe.configure({ timeout: 240_000 });

async function capture(page: Page, name: string) {
  if (SHOTS === undefined) return;
  await mkdir(SHOTS, { recursive: true });
  // A capture taken while a read is still pending shows placeholders, not the screen.
  await expect(page.locator("[data-slot=skeleton]")).toHaveCount(0);
  for (const [label, width, height] of [
    ["1280", 1280, 800],
    ["390", 390, 844],
  ] as const) {
    // Reduced motion throughout, or a capture catches a colour transition half way.
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await page.setViewportSize({ width, height });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({
      path: join(SHOTS, `${name}-${label}.png`),
      fullPage: true,
    });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({
      path: join(SHOTS, `${name}-${label}-dark.png`),
      fullPage: true,
    });
    await page.emulateMedia({ colorScheme: "light" });
    // The theme class follows the media query a frame later; a shot taken before it comes out faded.
    await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

test("captures the organization screens", async ({ hub, page }) => {
  test.skip(SHOTS === undefined, "set HX_SHOTS to a directory to capture screens");
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const origin = hub.primaryApplication().origin;
  const [row] = await hub
    .primaryApplication()
    .query("select slug from organization where name = $1", ["Acme"]);
  const base = `${origin}/o/${String(row?.["slug"])}`;
  const open = async (path: string, heading: string) => {
    await page.goto(`${base}/${path}`);
    await expect(page.getByRole("heading", { name: heading, level: 1 })).toBeVisible();
  };

  await open("home", "Home");
  await capture(page, "home-fresh");
  await open("daemons", "Daemons");
  await capture(page, "daemons-empty");
  await open("connections", "Connections");
  await capture(page, "connections-empty");

  await hub.seedSlackConnection("owner", "slack", "Acme");
  await hub.seedGitHubConnection("Acme", "acme-inc");
  const daemon = await hub.connectProviderDaemon("owner", "Acme");
  await hub.seedConnectedOnlyDaemon("owner", "laptop");
  const triggers = new OrganizationTriggers(page);
  await open("triggers", "Triggers");
  await triggers.startNew();
  await triggers.configureManual({
    name: "deploy",
    daemon,
    cwd: "/workspace",
    agent: "codex/gpt-5.4",
    mode: "full-access",
    thinking: "high",
    prompt: "Run it",
  });
  await triggers.save("deploy");
  await hub.seedTriggerRun("deploy", { minutesAgo: 3, status: "running" });
  await hub.seedTriggerRun("deploy", { minutesAgo: 42, status: "succeeded" });
  await hub.seedTriggerRun("deploy", { minutesAgo: 60 * 5, status: "failed" });
  await hub.seedTriggerRun("deploy", {
    minutesAgo: 60 * 30,
    status: "succeeded",
  });

  await hub.primaryApplication().query(
    `insert into workflow_step_runs
       (trigger_run_id, step_id, ordinal, status, output, failure_reason, started_at, completed_at)
     select trigger_runs.id, step.name, step.ordinal, step.status, step.output::jsonb, step.reason,
            created_at, completed_at
     from trigger_runs,
          (values ('prepare', 0, 'succeeded', '{"exit_code":0,"truncated":false}', null),
                  ('push-fix', 1, 'failed',
                   '{"exit_code":1,"truncated":false,"output_tail":"refused: CI is still failing\\n"}',
                   'script exited 1')) as step(name, ordinal, status, output, reason)
     where trigger_runs.status = 'failed'`,
  );
  // An agent step with a reported cost on the succeeded runs, for Usage and Home's cost.
  await hub.primaryApplication().query(
    `with step as (
       insert into workflow_step_runs (trigger_run_id, step_id, ordinal, status)
       select id, 'work', 0, 'succeeded' from trigger_runs where status = 'succeeded'
       returning id, trigger_run_id
     ), execution as (
       insert into agent_executions
         (organization_id, project_id, configuration_revision_id, workflow_step_run_id, status,
          started_at, completed_at, deadline_at, usage)
       select run.organization_id, run.project_id, run.configuration_revision_id, step.id,
              'succeeded', run.created_at, run.completed_at, now() + interval '1 hour',
              '{"inputTokens":39000,"cachedInputTokens":140000,"outputTokens":2200,"costUsd":0.62}'
       from step join trigger_runs run on run.id = step.trigger_run_id
       returning id
     )
     select count(*) from execution`,
  );
  await hub.primaryApplication().query(
    `update workflow_step_runs step set agent_execution_id = execution.id
     from agent_executions execution where execution.workflow_step_run_id = step.id`,
  );

  await open("home", "Home");
  await capture(page, "home-populated");
  await open("daemons", "Daemons");
  await capture(page, "daemons-populated");
  await open("connections", "Connections");
  await capture(page, "connections-populated");
  await open("triggers", "Triggers");
  await capture(page, "triggers");
  await triggers.startNew();
  await capture(page, "editor-new");
  await page.getByRole("button", { name: /^Start from a template/ }).click();
  await page
    .getByRole("button", { name: /^Use template: / })
    .first()
    .click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await capture(page, "template-dialog");
  await open("triggers", "Triggers");
  await page.getByRole("link", { name: "deploy" }).first().click();
  await expect(page.getByRole("button", { name: "Save alerts" })).toBeVisible();
  await capture(page, "trigger-alerts");
  await page.getByRole("link", { name: "Edit" }).first().click();
  await expect(page.getByRole("heading", { name: "Where it runs" })).toBeVisible();
  await capture(page, "editor-edit");
  await open("activity", "Activity");
  await capture(page, "activity");
  await page.getByRole("link", { name: "deploy" }).first().click();
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await capture(page, "run");
  const [failed] = await hub
    .primaryApplication()
    .query("select id from trigger_runs where status = 'failed' limit 1");
  await page.goto(`${base}/activity/${String(failed?.["id"])}`);
  await expect(page.getByText("push-fix").first()).toBeVisible();
  await capture(page, "run-steps");
  await open("sessions", "Sessions");
  await capture(page, "sessions");
  await page.goto(`${base}/settings`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await capture(page, "settings");
  await open("settings/usage", "Usage");
  await capture(page, "usage");
  await page.getByRole("radio", { name: "90 days" }).click();
  await expect(page.getByRole("heading", { name: "Runs and cost, last 90 days" })).toBeVisible();
  await page
    .getByRole("table", { name: "Runs and cost by trigger" })
    .getByRole("link", { name: "deploy", exact: true })
    .click();
  await expect(page).toHaveURL(/activity\?.*range=90d/);
  await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
  await page.goto(`${base}/settings/alerts`);
  await expect(page.getByRole("button", { name: "Turn on" })).toBeVisible();
  await capture(page, "alerts");
  await open("settings/keys", "Stored keys");
  await capture(page, "stored-keys-empty");
  await page.getByRole("button", { name: "Add key" }).click();
  await page.getByLabel("Name").fill("tracker");
  await page.getByLabel("Hosts").fill("tracker.example.com");
  await page.getByLabel("Value").fill("example-key-value");
  await capture(page, "stored-keys-add");
  await page.getByRole("button", { name: "Save key" }).click();
  await expect(page.getByRole("cell", { name: "tracker.example.com" })).toBeVisible();
  await capture(page, "stored-keys");
});
