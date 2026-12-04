import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { TriggerFormValue } from "./configuration/editor.js";
import { EventFields } from "./event-fields.js";

const form: TriggerFormValue = {
  name: "support",
  enabled: true,
  event: "slack.mention",
  connection: "acme",
  allowedUsers: "*",
  qualifiers: {},
  daemon: "devbox",
  cwd: "/workspace/webapp",
  runMaxRuntime: "",
  steps: [],
};
const connections = [{ id: "c1", slug: "acme", provider: "slack" as const, label: "Acme" }];

const noop = () => undefined;
const noErrors = {};

function render(discoverChoices: boolean) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <EventFields
        value={form}
        errors={noErrors}
        onChange={noop}
        connections={connections}
        organizationSlug="acme"
        discoverChoices={discoverChoices}
      />
    </QueryClientProvider>,
  );
}

test("Slack choice pickers appear for people who can manage the trigger", () => {
  const html = render(true);
  expect(html).toContain("Choose workspace");
  expect(html).toContain("Add channel");
});

test("members get the manual Slack filters without pickers or a discovery error", () => {
  const html = render(false);
  expect(html).not.toContain("Choose workspace");
  expect(html).not.toContain("Add channel");
  expect(html).not.toContain("Couldn&#x27;t load Slack choices");
  expect(html).toContain("Channels");
});
