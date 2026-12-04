import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TriggerInvocation } from "./read-invocation.js";

vi.mock("@tanstack/react-start", () => ({ useServerFn: () => () => {} }));
vi.mock("../webhooks/functions.js", () => ({ webhookSettings: () => {} }));
vi.mock("../queries/index.js", () => ({
  useSnapshotQuery: () => ({ status: "success", data: { baseUrl: "https://hub.test" } }),
}));
vi.mock("./webhook-card.js", () => ({ WebhookInvocation: () => <p>Webhook details</p> }));
vi.mock("./webhook-keys.js", () => ({ WebhookKeys: () => null }));

function render(runNowAvailable: boolean) {
  return renderToStaticMarkup(
    <TriggerInvocation
      organizationSlug="acme"
      triggerName="task"
      manual
      enabled
      canManage
      runNowAvailable={runNowAvailable}
    />,
  );
}

describe("trigger invocation instructions", () => {
  it("offers Run now only when the action is available", () => {
    expect(render(true)).toContain("Use Run now or send an authenticated webhook request.");
  });

  it("drops the Run now instruction but keeps the webhook details when it is unavailable", () => {
    const html = render(false);
    expect(html).not.toContain("Run now");
    expect(html).toContain("Send an authenticated webhook request.");
    expect(html).toContain("Webhook details");
  });
});
