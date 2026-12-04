import assert from "node:assert/strict";
import { it } from "vitest";
import { createApplicationRuntime } from "./application-runtime.js";
import type { ProviderRegistration } from "./providers/registration.js";
import { Route } from "./routes/health_.slack.js";
import { handleSlackHealth, startApplication, stopApplication } from "./server/runtime.js";
import type { SlackDeliveryStatus } from "./triggers/slack/source/index.js";

it("registers a public GET that reports only aggregate Socket Mode state and reason", async () => {
  const responses = [
    [200, { state: "connected" }],
    [200, { state: "connecting" }],
    [503, { state: "reconnecting" }],
    [503, { state: "stopped" }],
    [503, { state: "actionNeeded", reason: "socketModeOff" }],
  ] as const satisfies readonly (readonly [number, SlackDeliveryStatus])[];
  const source = { current: undefined as SlackDeliveryStatus | undefined };

  assert.deepEqual(Route.options.server?.handlers, { GET: handleSlackHealth });
  await startApplication(() =>
    createApplicationRuntime({
      database: null,
      auth: null,
      entitlements: null,
      billing: null,
      registrations: [slackRegistration(() => source.current)],
      close: () => Promise.resolve(),
    }),
  );
  try {
    const unconfigured = await handleSlackHealth();
    assert.equal(unconfigured.status, 200);
    assert.equal(unconfigured.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await unconfigured.json(), { state: "none" });

    for (const [code, body] of responses) {
      source.current = { ...body, ...privateDetails };
      const response = await handleSlackHealth();
      assert.equal(response.status, code);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.deepEqual(await response.json(), body);
    }
  } finally {
    await stopApplication();
  }
});

const privateDetails = {
  appId: "private-app",
  appToken: "private-token",
  teamId: "private-team",
  organizationId: "private-org",
  projectId: "private-project",
  workspaceName: "private-workspace",
  url: "https://private.test",
  error: "private-error",
};

function slackRegistration(
  readStatus: () => SlackDeliveryStatus | undefined,
): ProviderRegistration {
  return {
    connection: { name: "slack", status: () => ({}), actions: {} },
    triggerProviders: [],
    sources: [],
    outputs: [],
    requests: [],
    get slackDelivery() {
      const status = readStatus();
      return status === undefined
        ? undefined
        : { status: () => status, retry: () => Promise.resolve() };
    },
  };
}
