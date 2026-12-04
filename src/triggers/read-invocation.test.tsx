import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TriggerInvocation } from "./read-invocation.js";
import type { ManualAccess } from "./run-now-reason.js";

vi.mock("@tanstack/react-start", () => ({ useServerFn: () => () => {} }));
vi.mock("../webhooks/functions.js", () => ({ webhookSettings: () => {} }));
vi.mock("../queries/index.js", () => ({
  useSnapshotQuery: () => ({ status: "success", data: { baseUrl: "https://hub.test" } }),
}));
vi.mock("./webhook-card.js", () => ({ WebhookInvocation: () => <p>Webhook details</p> }));
vi.mock("./webhook-keys.js", () => ({ WebhookKeys: () => null }));

function render(access: ManualAccess, enabled = true) {
  return renderToStaticMarkup(
    <TriggerInvocation
      organizationSlug="acme"
      triggerName="task"
      manual
      enabled={enabled}
      canManage
      access={access}
    />,
  );
}

describe("trigger invocation instructions", () => {
  it("offers Run now when the action is available", () => {
    expect(render("run-now")).toContain("Use Run now or send an authenticated webhook request.");
  });

  it("offers only the webhook when Run now is unavailable but a request can still run", () => {
    const html = render("webhook");
    expect(html).not.toContain("Use Run now");
    expect(html).toContain("Send an authenticated webhook request.");
    expect(html).toContain("Webhook details");
  });

  it.each([
    [false, "Run now and webhook requests are unavailable while this trigger is off."],
    [
      true,
      "Run now and webhook requests are unavailable because no one is allowed to run this trigger.",
    ],
  ])("says neither works when the trigger is not accepting calls (enabled %s)", (enabled, text) => {
    const html = render("none", enabled);
    expect(html).toContain(text);
    expect(html).not.toContain("Send an authenticated webhook request.");
    expect(html).toContain("Webhook details");
  });
});
