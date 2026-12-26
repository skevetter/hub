import { expect } from "@playwright/test";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

const owner = {
  name: "Filter Owner",
  email: "filter-owner@example.com",
  password: "filter-owner-password",
};

test("says which filter turned a GitHub comment away", async ({ hub, page }) => {
  test.setTimeout(90_000);
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const daemon = await hub.connectProviderDaemon("owner", "Acme");
  await hub.seedGitHubConnection("Acme", "acme-inc");
  // The signed delivery below is for this installation.
  await hub.primaryApplication().query("update github_connections set installation_id = 42", []);

  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await triggers.startNew();
  await triggers.switchToYaml();
  await triggers.replaceYaml(`name: comments
on:
  github.issue_comment:
    connection: acme-inc
    filters: { from_users: [hubot] }
run:
  target: { daemon: ${daemon}, cwd: /workspace/acme }
  agent: { provider: codex, mode: full-access }
  prompt: Answer the comment
`);
  await triggers.save("comments");
  await hub.deliverUnroutedGitHubEvent("octocat");

  await page.getByRole("link", { name: "comments", exact: true }).click();
  const section = page.getByRole("region", { name: "Events that did not start it" });
  await expect(section).toContainText("Sender octocat is not an allowed user");
  await expect(section).toContainText("Issue comment, ");
  await page.screenshot({ path: "/tmp/shots/turned-kind-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(section.getByText("Sender octocat is not an allowed user")).toBeVisible();
  await page.screenshot({ path: "/tmp/shots/turned-kind-phone.png", fullPage: true });
});
