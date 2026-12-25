import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import type { AuthServer } from "../../auth/server.js";
import { HubHarness } from "../../daemons/test-utils/hub-harness.js";
import type { Database } from "../../db/types.js";
import { DynamicProviderRuntime } from "../../provider-applications/internal/runtime-owner.js";

const WEBHOOK_SECRET = "workflow-run-webhook-secret";

/** GitHub's REST API, as far as matching a workflow run needs it. */
const githubApi: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const { pathname } = new URL(request.url);
  if (pathname.endsWith("/access_tokens")) {
    const expires = new Date(Date.now() + 3_600_000).toISOString();
    return Response.json({ token: "installation-token", expires_at: expires }, { status: 201 });
  }
  if (pathname.endsWith("/actions/workflows/20/runs")) {
    return Response.json({ total_count: 0, workflow_runs: [] });
  }
  if (pathname.endsWith("/actions/jobs/1/logs")) {
    const location = "https://logs.example.test/job?sig=signed";
    return new Response(null, { status: 302, headers: { location } });
  }
  if (new URL(request.url).hostname === "logs.example.test") {
    return new Response("##[error]integration boom");
  }
  if (pathname.endsWith("/actions/runs/10/attempts/1/jobs")) {
    const job = { id: 1, name: "test", conclusion: "failure", html_url: null, steps: [] };
    return Response.json({ total_count: 1, jobs: [job] });
  }
  return Response.json({ message: "Not Found" }, { status: 404 });
};

/** A webhook never asks who is signed in. */
function unusedAuth(): AuthServer {
  return {
    handle: () => Promise.reject(new Error("unused")),
    resources: () => Promise.reject(new Error("unused")),
    resolveOrganizationAccess: () => Promise.reject(new Error("unused")),
    resolveAccount: () => Promise.reject(new Error("unused")),
    rejectCookieMutation: () => undefined,
    close: () => Promise.resolve(),
  };
}

/** The GitHub App exactly as a Hub configured in the browser runs it. */
async function configuredGitHubApp(database: Database) {
  const runtime = new DynamicProviderRuntime({
    database,
    auth: unusedAuth(),
    applicationBaseUrl: "https://hub.test",
    fetch: githubApi,
  });
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const candidate = await runtime.prepare({
    provider: "github",
    configuration: {
      provider: "github",
      appId: "1",
      appSlug: "hub-test",
      clientId: "client",
      clientSecret: "secret",
      privateKey,
      webhookSecret: WEBHOOK_SECRET,
    },
    callbackOrigin: "https://hub.test",
    identity: { provider: "github", id: "1", name: "Hub test", ownerLogin: "getpaseo" },
    configurationVersion: 1,
  });
  await candidate.start();
  candidate.publish();
  return runtime;
}

function failedRunDelivery(): Request {
  const body = JSON.stringify({
    action: "completed",
    installation: { id: 9001 },
    repository: { id: 9101, full_name: "getpaseo/hub" },
    sender: { login: "octocat" },
    workflow_run: {
      id: 10,
      name: "CI",
      workflow_id: 20,
      run_number: 7,
      run_attempt: 1,
      event: "push",
      conclusion: "failure",
      head_branch: "main",
      head_sha: "abc123",
      html_url: "https://github.com/getpaseo/hub/actions/runs/10",
      head_repository: { id: 9101 },
      pull_requests: [],
    },
  });
  const signature = createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
  return new Request("https://hub.test/webhook", {
    method: "POST",
    headers: {
      "X-GitHub-Event": "workflow_run",
      "X-GitHub-Delivery": "workflow-run-delivery",
      "X-Hub-Signature-256": `sha256=${signature}`,
    },
    body,
  });
}

function configuration(daemon: string): string {
  return [
    "environments:",
    "  - name: ci",
    "    kind: daemon",
    `    daemon: ${daemon}`,
    "    cwd: /workspace",
    "triggers:",
    "  - name: fix-ci",
    "    on: github.workflow_run_completed",
    "    max_runtime: 2h",
    "    filters:",
    "      connection: getpaseo",
    "      repo: getpaseo/hub",
    "      conclusions: [failure]",
    "      from_users: [octocat]",
    "      include_failed_logs: true",
    "    steps:",
    "      - id: fix",
    "        environment: ci",
    "        max_runtime: 1h",
    "        idle_timeout: 5m",
    "        agent: { provider: opencode, mode: full-access }",
    '        prompt: [{ text: "Fix CI: ${{ paseo.context }}" }]',
  ].join("\n");
}

describe("a failed workflow run delivered by GitHub", () => {
  let hub: HubHarness | undefined;

  afterEach(async () => {
    await hub?.stop();
  }, 120_000);

  it("starts an agent on the daemon with the failing job in its prompt", async () => {
    let github: DynamicProviderRuntime | undefined;
    hub = await HubHarness.start(undefined, {
      registrations: async (database) => {
        github = await configuredGitHubApp(database);
        return github.registrations().filter(({ connection }) => connection.name === "github");
      },
    });
    await hub.connectDaemon();
    await hub.seedCurrentProjectResources();
    const installed = await hub.installConfiguration({
      yaml: configuration(hub.connectedDaemonSlug()),
    });
    assert.equal(installed.status, 201, JSON.stringify(installed));

    const webhook = github?.registrations()[0]?.requests[0];
    assert.ok(webhook);
    const response = await webhook.handle(failedRunDelivery());
    assert.equal(response.status, 200);

    const launch = await hub.waitForCreatedAgentLaunch();
    assert.match(JSON.stringify(launch), /Fix CI: .*abc123/u);
    assert.match(JSON.stringify(launch), /integration boom/u);
    assert.match(JSON.stringify(launch), /\\"name\\":\\"test\\"|"name":"test"/u);
  }, 120_000);
});
