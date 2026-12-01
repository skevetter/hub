import { expect, type Page } from "@playwright/test";
import { test } from "./app.js";

const owner = {
  name: "Alice",
  email: "alice-member-links@example.com",
  password: "alice-member-links-password",
};
const member = {
  name: "Mina",
  email: "mina-member-links@example.com",
  password: "mina-member-links-password",
};

function organizationUrl(page: Page, path: string): string {
  const base = /^.*\/o\/[^/]+/u.exec(page.url())?.[0];
  if (base === undefined) throw new Error(`Not on an organization page: ${page.url()}`);
  return `${base}${path}`;
}

test("a member is not offered the trigger editor from Dropped activity or Home", async ({
  hub,
  page,
}) => {
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  await hub.primaryApplication().query(
    `with target as (
       select member.organization_id from member join "user" on "user".id = member.user_id
       where lower("user".email) = $1 limit 1
     )
     insert into provider_event_receipts
       (organization_id, provider, delivery_id, source, repo, payload, received_at, dropped_reason)
     select organization_id, 'github', gen_random_uuid()::text,
            'github.issue_comment', 'example/workspace', '{}'::jsonb, now(), 'no_project_route'
     from target`,
    [owner.email],
  );
  const dropped = organizationUrl(page, "/activity?view=dropped");
  const home = organizationUrl(page, "");

  await page.goto(dropped);
  await expect(page.getByRole("table", { name: "Dropped events" })).toContainText(
    "example/workspace",
  );
  await expect(page.getByRole("link", { name: "Create one" })).toBeVisible();
  await page.goto(home);
  await expect(page.getByRole("link", { name: "New trigger" })).toBeVisible();

  await hub.addNewMember("owner", "member", member);
  const memberPage = hub.browserPage("member");
  await memberPage.goto(dropped);
  await expect(memberPage.getByRole("table", { name: "Dropped events" })).toContainText(
    "example/workspace",
  );
  await expect(memberPage.getByRole("link", { name: "Create one" })).toHaveCount(0);
  await memberPage.goto(home);
  await expect(
    memberPage.getByText("Ask an organization admin to create a trigger."),
  ).toBeVisible();
  await expect(memberPage.getByRole("link", { name: "New trigger" })).toHaveCount(0);
});
