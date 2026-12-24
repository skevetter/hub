import { expect } from "@playwright/test";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

const SHOTS = "e2e/screenshots/triggers";
const owner = {
  name: "Trigger Owner",
  email: "trigger-owner@example.com",
  password: "trigger-owner-password",
};

test("offers the agent reply toggle only for a Linear trigger", async ({ hub, page }) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await triggers.startNew();

  const reply = page.getByRole("checkbox", { name: "Post the agent's reply" });
  await expect(reply).toHaveCount(0);
  await page.getByRole("combobox", { name: "When this happens" }).click();
  await page.getByRole("option", { name: /linear\.comment_created/u }).click();
  await expect(reply).toBeVisible();
  await expect(reply).not.toBeChecked();
  await reply.check();
  await expect(reply).toBeChecked();
});

test("requires daemon setup before trigger configuration", async ({ hub, page }) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const triggers = new OrganizationTriggers(page);

  await triggers.open();
  await expect(page.getByText("Triggers need a daemon that can run agents.")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByLabel("Search triggers")).toHaveCount(0);
  await expect(page.getByLabel("Rows per page")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Go to Daemons" })).toHaveAttribute(
    "href",
    /\/o\/[^/]+\/daemons$/u,
  );
  await page.screenshot({ path: `${SHOTS}/00-no-daemon-callout.png`, fullPage: true });
  await page.goto(`${page.url().split("?")[0]}?q=absent`);
  await expect(page.getByRole("alert")).toContainText("Add a daemon first");
  await page.getByRole("link", { name: "Clear filters" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Search triggers")).toHaveCount(0);
  await expect(page.locator("#triggers-title")).toBeFocused();
  await triggers.startNew();
  await triggers.expectWaitingForDaemon();
  await triggers.peekAtBlankDraft();
  await triggers.exploreEventQualifiers();
  await expect(
    page.getByText("No daemon is connected to this organization yet", { exact: false }),
  ).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Run on daemon" })).toBeHidden();
  await expect(page.getByText("Choose a daemon first", { exact: false })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/00-no-daemons.png`, fullPage: true });
  await page.getByRole("link", { name: "Go to Daemons" }).click();
  await expect(page).toHaveURL(/\/daemons$/u);
  await expect(page.getByRole("heading", { name: "Daemons", level: 1 })).toBeVisible();
});

test("creates a trigger visually, preserves advanced YAML through the form, and explains legacy workflows", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const daemon = await hub.connectProviderDaemon("owner", "Acme");
  await hub.seedSlackConnection("owner", "company-slack", "Acme Slack");
  const triggers = new OrganizationTriggers(page);

  await test.step("the flat organization trigger list is the starting point", async () => {
    await triggers.open();
    await triggers.expectEmpty();
    await triggers.capture(`${SHOTS}/01-empty-trigger-list.png`);
  });

  await test.step("the common setup stays in one small form", async () => {
    await triggers.startNew();
    await triggers.expectDaemonPreselected(daemon);
    await page.screenshot({ path: `${SHOTS}/01b-daemon-required.png`, fullPage: true });
    await triggers.expectRefusedOnSubmit("Working directory is required.");
    await triggers.configureSlackMention({
      name: "slack-help",
      connection: "company-slack",
      daemon,
      cwd: "/workspace/acme",
      users: "U123, U456",
      agent: "opencode/gateway/vendor/model-v1",
      mode: "full-access",
      thinking: "high",
      providerOptions: '{"sandbox_mode":"workspace-write"}',
      prompt: "Handle the Slack request.",
    });
    await triggers.exerciseContinuity();
    await triggers.expectMergeTagsAndAutosizing();
    await triggers.expectAgentSearch();
    await triggers.expectComboboxes();
    await triggers.changePrompt("Handle the Slack request.");
    await triggers.expectDisclosureRailsAtPhoneWidth();
    await page.evaluate(() => window.scrollTo({ top: 0 }));
    await triggers.capture(`${SHOTS}/02-configured-form.png`);
    await triggers.captureInstructions(`${SHOTS}/02b-agent-instructions.png`);
    await triggers.captureExpandedAgent(`${SHOTS}/02c-expanded-model-combobox.png`);
  });

  await test.step("YAML mirrors the form and remains the canonical editable document", async () => {
    await triggers.switchToYaml();
    await page.waitForFunction(() => window.scrollY === 0);
    await triggers.expectYamlContains(
      "provider: opencode",
      "model: gateway/vendor/model-v1",
      "mode: full-access",
      "sandbox_mode: workspace-write",
      "mode: conversation",
    );
    await triggers.capture(`${SHOTS}/03-generated-yaml.png`);
  });

  await test.step("a mode the daemon does not offer is refused at save, not at the first run", async () => {
    // `Invalid mode 'default' for provider 'opencode'. Available modes: build, plan` was a
    // production run failure. The daemon's catalog answers before anything is stored.
    await triggers.replaceYaml(
      advancedTriggerYaml(daemon).replace("mode: full-access", "mode: default"),
    );
    await triggers.expectRefusedOnSubmit(
      "run.agent.mode: Mode 'default' is not available for provider 'opencode'",
    );
    await triggers.replaceYaml(
      advancedTriggerYaml(daemon).replace("provider: opencode", "provider: gemini"),
    );
    await triggers.expectRefusedOnSubmit("Provider 'gemini' cannot run unattended Hub automations");
    await triggers.capture(`${SHOTS}/03b-refused-mode.png`);
  });

  await test.step("valid YAML saves and lists", async () => {
    await triggers.replaceYaml(advancedTriggerYaml(daemon));
    await triggers.save("slack-help");
    await triggers.expectOperationalList("slack-help");
    await triggers.capture(`${SHOTS}/04-saved-trigger-list.png`);
  });

  await test.step("the form projects advanced YAML without hiding or deleting it", async () => {
    await triggers.openTrigger("slack-help");
    await triggers.expectFormAgent({
      agent: "opencode/gateway/vendor/model-v1",
      mode: "full-access",
      providerOptions: '{\n  "sandbox_mode": "workspace-write",\n  "approval_policy": "never"\n}',
      prompt: "Handle the Slack request.",
    });
    await triggers.capture(`${SHOTS}/05-round-tripped-form.png`);
    await triggers.changePrompt("Handle the Slack request and report what changed.");
    await triggers.save("slack-help");
  });

  await test.step("a form save retains comments and every YAML-only field", async () => {
    await triggers.openTrigger("slack-help");
    await triggers.switchToYaml();
    await triggers.expectYamlContains(
      "# survives form edits",
      "thinkingOptionId: high",
      "newBranch: trigger-work",
      "channels:",
      "slack.reply:",
      "auto_archive: false",
      "Handle the Slack request and report what changed.",
    );
    await triggers.capture(`${SHOTS}/06-preserved-advanced-yaml.png`);
    await page.getByRole("button", { name: "Triggers" }).click();
  });

  await test.step("legacy multi-step workflows remain visible and are never silently flattened", async () => {
    await hub.seedLegacyTrigger("owner", "legacy-review", legacyWorkflowYaml);
    await triggers.open();
    await triggers.openTrigger("legacy-review");
    await triggers.expectLegacyReadOnly();
    await triggers.capture(`${SHOTS}/07-legacy-workflow-warning.png`);
  });
});

for (const scenario of [
  { event: "github.issue_label_added", name: "issue-label" },
  { event: "github.pull_request_label_added", name: "pr-label" },
]) {
  test(`saves, reloads, and requires a label for ${scenario.event}`, async ({ hub, page }) => {
    await hub.signUpAs("owner", owner);
    await hub.createOrganization("owner", "Acme");
    const daemon = await hub.connectProviderDaemon("owner", "Acme");
    await hub.connectGitHub("owner");
    const triggers = new OrganizationTriggers(page);

    await test.step("reject an otherwise complete form with an empty or blank label", async () => {
      await triggers.open();
      await triggers.startNew();
      await triggers.configureLabelAdded({ ...scenario, daemon });
      await triggers.expectLabelRequiredOnSubmit();
      await triggers.changeAddedLabel("   ");
      await triggers.expectLabelRequiredOnSubmit();
      await triggers.capture(`${SHOTS}/${scenario.name}-required.png`);
    });

    await test.step("save through the form and verify persisted YAML after reload", async () => {
      await triggers.changeAddedLabel("ready-for-review");
      await triggers.save(scenario.name);
      await triggers.openTrigger(scenario.name);
      await triggers.expectPersistedLabel(scenario.event, "ready-for-review");
    });

    await test.step("reject clearing a saved label without changing the saved trigger", async () => {
      await triggers.changeAddedLabel("");
      await triggers.expectLabelRequiredOnSubmit();
      await triggers.expectPersistedLabel(scenario.event, "ready-for-review");
    });

    await test.step("edit the label and verify the new value survives another reload", async () => {
      await triggers.changeAddedLabel("ready-to-ship");
      await triggers.save(scenario.name);
      await triggers.openTrigger(scenario.name);
      await triggers.expectPersistedLabel(scenario.event, "ready-to-ship");
      await triggers.capture(`${SHOTS}/${scenario.name}-persisted.png`);
    });
  });
}

test("keeps named manual callers when saving and previews the audience dropped by a schedule", async ({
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
    name: "manual-release",
    daemon,
    cwd: "/workspace/acme",
    agent: "opencode/gateway/vendor/model-v1",
    mode: "full-access",
    thinking: "low",
    prompt: "Private instructions for the release.",
  });
  await page.getByRole("radio", { name: "Specific people" }).check();
  await page.getByLabel("Caller names").fill("alice, bob");
  const summary = `When a manual or webhook request arrives from alice or bob, run opencode/gateway/vendor/model-v1 on daemon ${daemon}.`;
  await expect(page.getByText(summary, { exact: true })).toBeVisible();
  await triggers.save("manual-release");
  await expect(page.getByRole("row").filter({ hasText: "manual-release" })).toContainText(summary);

  await triggers.openTrigger("manual-release");
  await expect(page.getByLabel("Caller names")).toHaveValue("alice, bob");
  await page.getByLabel("Working directory").fill("/workspace/next");
  await triggers.save("manual-release");
  await triggers.openTrigger("manual-release");
  await expect(page.getByLabel("Caller names")).toHaveValue("alice, bob");

  const event = page.getByRole("combobox", { name: "When this happens" });
  await event.press("Enter");
  await page.getByPlaceholder("Select an event\u2026").fill("schedule.tick");
  await page.keyboard.press("Enter");
  const preview = page.getByRole("alert").filter({ hasText: "Switch to Schedule?" });
  await expect(preview).toContainText("Audience");
  await expect(event).toHaveAttribute("data-value", "manual.run");
  await expect(event).toBeFocused();
  await page.keyboard.press("Tab");
  const keepEvent = page.getByRole("button", { name: "Keep current event" });
  await expect(keepEvent).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(preview).toBeHidden();
  await expect(event).toBeFocused();
  await expect(page.getByLabel("Caller names")).toHaveValue("alice, bob");

  await event.press("Enter");
  await page.getByPlaceholder("Select an event\u2026").fill("schedule.tick");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Change event", exact: true }).press("Enter");
  await expect(event).toHaveAttribute("data-value", "schedule.tick");
  await expect(page.getByRole("heading", { name: "Who can invoke it" })).toBeHidden();
  await triggers.switchToYaml();
  await triggers.expectYamlContains("schedule.tick:", "/workspace/next");
  await expect(page.getByRole("textbox", { name: "Trigger YAML" })).not.toContainText("from_users");
});

for (const scenario of [
  "viewport with a long caller",
  "unknown filter blocks saving",
  "empty caller list remains editable",
  "serialization errors reach the form",
] as const) {
  test(`trigger editor review: ${scenario}`, async ({ hub, page }) => {
    await hub.signUpAs("owner", owner);
    await hub.createOrganization("owner", "Acme");
    const daemon = await hub.connectProviderDaemon("owner", "Acme");
    const triggers = new OrganizationTriggers(page);
    await triggers.open();
    await triggers.startNew();
    await triggers.configureManual({
      name: "manual-review",
      daemon,
      cwd: "/workspace/acme",
      agent: "opencode/gateway/vendor/model-v1",
      mode: "full-access",
      thinking: "low",
      prompt: "Handle the request.",
    });
    if (scenario === "viewport with a long caller") {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("radio", { name: "Specific people" }).check();
      const name = "x".repeat(1024);
      await page.getByLabel("Caller names").fill(name);
      await expect(page.getByText(new RegExp(name, "u"))).toBeVisible();
      const layout = await page.evaluate(() => ({
        viewport: document.documentElement.clientWidth,
        document: document.documentElement.scrollWidth,
        caller: document.getElementById("trigger-allowed-users")?.getBoundingClientRect().right,
      }));
      expect(layout.viewport).toBe(390);
      expect(layout.document).toBe(390);
      expect(layout.caller).toBeLessThanOrEqual(390);
      return;
    }
    await triggers.switchToYaml();
    const filters = {
      "unknown filter blocks saving": "      from_users: [alice]\n      future_filter: true\n",
      "empty caller list remains editable": "      from_users: []\n",
      "serialization errors reach the form": "      from_users: &audience [alice]\n",
    }[scenario];
    await triggers.replaceYaml(`name: manual-review
on:
  manual.run:
    filters:
${filters}run:
  target: { daemon: ${daemon}, cwd: /workspace/acme }
  agent:
    provider: opencode
    model: gateway/vendor/model-v1
    mode: full-access
${scenario === "serialization errors reach the form" ? "    options: { audience: *audience }\n" : ""}  prompt: Handle the request.
`);
    if (scenario === "empty caller list remains editable") {
      await triggers.save("manual-review");
      await triggers.openTrigger("manual-review");
      await expect(
        page.getByRole("alert").filter({ hasText: "Nobody can run this trigger" }),
      ).toBeVisible();
      await page.getByLabel("Working directory").fill("/workspace/other");
      await triggers.save("manual-review");
      await triggers.openTrigger("manual-review");
      await triggers.switchToYaml();
      await triggers.expectYamlContains("from_users: []", "/workspace/other");
      return;
    }
    await page.getByRole("radio", { name: "Form", exact: true }).check();
    if (scenario === "unknown filter blocks saving") {
      await page.getByLabel("Working directory").fill("/workspace/other");
      await expect(page.getByRole("alert").filter({ hasText: "future_filter" })).toContainText(
        "Unrecognized key",
      );
      await expect(page.getByRole("button", { name: "Create trigger" }).first()).toBeDisabled();
      await triggers.switchToYaml();
      await triggers.expectYamlContains("future_filter: true", "/workspace/other");
      await triggers.replaceYaml(`name: manual-review
on:
  manual.run:
    filters: { from_users: [alice] }
run:
  target: { daemon: ${daemon}, cwd: /workspace/other }
  agent: { provider: opencode, model: gateway/vendor/model-v1, mode: full-access }
  prompt: Handle the request.
`);
      await page.getByRole("radio", { name: "Form", exact: true }).check();
      await expect(page.getByRole("button", { name: "Create trigger" }).first()).toBeEnabled();
      return;
    }
    await page.getByRole("combobox", { name: "When this happens" }).click();
    await page.getByRole("option", { name: "Schedule schedule.tick" }).click();
    await page.getByRole("button", { name: "Change event", exact: true }).click();
    await triggers.expectRefusedOnSubmit("shared with another field through a YAML anchor");
  });
}

test("editing aliased GitHub labels keeps the sender allowlist fixed", async ({ hub, page }) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const daemon = await hub.connectProviderDaemon("owner", "Acme");
  await hub.connectGitHub("owner");
  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await triggers.startNew();
  await triggers.configureManual({
    name: "alias-audience",
    daemon,
    cwd: "/workspace/acme",
    agent: "opencode/gateway/vendor/model-v1",
    mode: "full-access",
    thinking: "low",
    prompt: "Review the issue.",
  });
  await triggers.switchToYaml();
  await triggers.replaceYaml(`name: alias-audience
on:
  github.issue_created:
    connection: acme-inc-github
    filters:
      from_users: &names
        - alice # keep Alice
      labels: *names
run:
  target: { daemon: ${daemon}, cwd: /workspace/acme }
  agent: { provider: opencode, model: gateway/vendor/model-v1, mode: full-access }
  prompt: Review the issue.
`);
  await triggers.save("alias-audience");
  await triggers.openTrigger("alias-audience");
  const users = page.getByLabel("GitHub usernames", { exact: true });
  const labels = page.getByLabel("Required labels", { exact: true });
  await expect(users).toHaveValue("alice");
  await expect(users).toBeDisabled();
  await expect(labels).toHaveValue("alice");
  await labels.fill("alice\nbob");
  await triggers.save("alias-audience");
  await triggers.openTrigger("alias-audience");
  await expect(users).toHaveValue("alice");
  await expect(users).toBeEditable();
  await expect(labels).toHaveValue("alice\nbob");
  await triggers.switchToYaml();
  await triggers.expectYamlContains("from_users: &names", "alice # keep Alice");
});

test("shared YAML anchors are read-only in the form until the reference is removed", async ({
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
    name: "shared-anchor",
    daemon,
    cwd: "/workspace/acme",
    agent: "opencode/gateway/vendor/model-v1",
    mode: "full-access",
    thinking: "low",
    prompt: "Handle the request.",
  });
  await triggers.switchToYaml();
  await triggers.replaceYaml(`name: shared-anchor
on:
  manual.run:
    filters:
      from_users: &names [alice]
run:
  target: { daemon: ${daemon}, cwd: /workspace/acme }
  agent:
    provider: opencode
    model: gateway/vendor/model-v1
    mode: full-access
    options: { names: *names }
  prompt: Handle the request.
`);
  await page.getByRole("radio", { name: "Form", exact: true }).check();
  await expect(page.getByLabel("Caller names")).toBeDisabled();
  await expect(page.getByRole("radio", { name: "Everyone", exact: true })).toBeDisabled();
  await expect(page.getByLabel("Caller names")).toHaveAccessibleDescription(
    /shared with another field through a YAML anchor/u,
  );
  await expect(page.getByLabel("Working directory")).toBeEditable();
});

function advancedTriggerYaml(daemon: string) {
  return `# survives form edits
name: slack-help
enabled: true
on:
  slack.mention:
    connection: company-slack
    filters:
      from_users: [U123, U456]
      channels: [engineering]
run:
  target:
    daemon: ${daemon}
    cwd: /workspace/acme
    worktree:
      mode: branch-off
      newBranch: trigger-work
  agent:
    provider: opencode
    model: gateway/vendor/model-v1
    mode: full-access
    thinkingOptionId: high
    options:
      sandbox_mode: workspace-write
      approval_policy: never
  prompt: Handle the Slack request.
  max_runtime: 90m
  idle_timeout: 15m
  outputs:
    slack.reply:
      max: 5
  auto_archive: false
`;
}

const legacyWorkflowYaml = `name: legacy-review
on: slack.mention
steps:
  - id: classify
    agent: classifier
    prompt: Classify the request.
  - id: implement
    agent: engineer
    prompt: Implement it.
`;
