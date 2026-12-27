import { expect } from "@playwright/test";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

const NAME = "nightly-build";
const owner = {
  name: "Offline Owner",
  email: "offline-daemon-owner@example.test",
  password: "offline-daemon-owner-password",
};

const yaml = (daemon: string) => `name: ${NAME}
on:
  manual.run:
    filters:
      from_users: ["${owner.email}"]
max_runtime: 1m
target:
  daemon: ${daemon}
  cwd: /workspace
steps:
  - id: build
    script: ./build.sh
    max_runtime: 1m
`;

test("a run says it waits for an offline daemon, then that it was lost to it", async ({
  hub,
  page,
}) => {
  test.setTimeout(240_000);
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const daemon = await hub.connectProviderDaemon("owner", "Acme");
  const triggers = new OrganizationTriggers(page);
  await triggers.open();
  await triggers.startNew();
  await triggers.switchToYaml();
  await triggers.replaceYaml(yaml(daemon));
  await triggers.save(NAME);
  await triggers.openReadView(NAME);
  hub.disconnectProviderDaemon(daemon);

  await page.getByRole("button", { name: "Run now" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Start run" }).click();
  await page.getByRole("link", { name: "View run" }).first().click();
  await expect(page.getByText(`Waiting for daemon ${daemon}`)).toBeVisible({ timeout: 45_000 });

  const lost = `was offline until the deadline`;
  await expect(page.getByText(lost).first()).toBeVisible({ timeout: 150_000 });
  await expect(page.getByText("Reconnect the daemon, then Run again.").first()).toBeVisible();
  await page.goto(page.url().replace(/\/[0-9a-f-]+$/u, ""));
  await expect(page.getByRole("table", { name: "Trigger activity" })).toContainText(
    `Daemon ${daemon} ${lost}`,
  );
});
