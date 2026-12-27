import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { z } from "zod";
import { createGitHubAuth } from "../auth/github.js";
import { createGitHubRegistration } from "../providers/github/index.js";
import { createRequestCredentials } from "../providers/request-credentials.js";
import {
  compiledConfigurationHash,
  parseCompiledHubConfig,
  type CompiledHubConfig,
} from "../config/compiler.js";
import { createTestDatabase, type TestDatabaseOptions } from "../db/test-utils/embedded.js";
import type { Database, DurableProviderEvent, TriggerRunRecord } from "../db/types.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { compileTriggerDocument } from "../triggers/configuration/index.js";
import type { AcceptedTriggerProviderMatch, TriggerProvider } from "../triggers/index.js";
import { parseInvocation } from "../triggers/invocation.js";
import { createDurableWorkflowHandler, type DurableWorkflowEngine } from "./engine.js";
import { createRunNotifier, NO_NOTIFY_DESTINATION } from "../alerts/notify.js";
import { createAlertSender } from "../alerts/send.js";
import { NOTIFY_INTERRUPTED_REASON } from "./notify-step-reasons.js";
import type { OutboundRequest, OutboundResponse, SendRequest } from "./http-request.js";
import type { RequestCredentials } from "./request-credentials.js";
import { REQUEST_INTERRUPTED_REASON } from "./request-step-reasons.js";

const MANUAL_EVENT = {
  manual: { actor: "alice", input: "ship it", trigger: "notify", delivery_id: "d-1" },
};

function stepsDocument(steps: string): string {
  return `
name: notify
on:
  manual.run:
    filters:
      from_users: [alice]
target:
  daemon: devbox
  cwd: /workspace/webapp
steps:
${steps}`;
}

const TWO_REQUESTS = stepsDocument(`  - id: lookup
    request:
      method: GET
      url: https://service.example/items/\${{ paseo.prompt }}?q=\${{ paseo.prompt }}
  - id: post
    request:
      method: POST
      url: https://api.github.com/repos/acme/app/issues/\${{ steps.lookup.outputs.body.number }}/comments
      headers:
        authorization: Bearer \${{ paseo.connections.acme.token }}
      body:
        number: \${{ steps.lookup.outputs.body.number }}
        body: "Found: \${{ steps.lookup.outputs.body.title }}"
`);

const GITHUB_GRANT = `    github:
      connection: acme
      repositories: [ACME/app, acme/docs]
      permissions: { pull_requests: write }
      duration: 1ms
`;

const GITHUB_REQUEST = `  - id: post
    request:
      method: POST
      url: https://api.github.com/repos/acme/app/pulls
      headers:
        authorization: Bearer \${{ paseo.connections.acme.token }}
        x-token: \${{ paseo.connections.acme.token }}
      body: { title: Draft, head: feature, base: main, draft: true }
`;

const SCOPED_REQUEST = stepsDocument(GITHUB_REQUEST + GITHUB_GRANT);

const GITHUB_CONNECTION = {
  id: randomUUID(),
  organizationId: "org-1",
  installationId: 42,
  accountId: "7",
  accountLogin: "acme",
  accountType: "Organization",
  slug: "acme",
  status: "active",
  providerApplicationId: "1",
} as const;

interface Fixture {
  database: Database;
  entitlements: EntitlementsService;
  configuration: CompiledHubConfig;
  provider: TriggerProvider;
  trigger: DurableProviderEvent;
  receiptId: string;
}

async function fixture(document: string, options: TestDatabaseOptions = {}): Promise<Fixture> {
  const database = await createTestDatabase({ ...options, organizationIds: ["org-1"] });
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });
  await entitlements.stamp("org-1", UNLIMITED_TEMPLATE, { source: "provisioning", planId: null });
  const project = await database.createProject({
    organizationId: "org-1",
    name: "Scripts",
    slug: randomUUID(),
    createdByUserId: "user-1",
  });
  const compiled = compileTriggerDocument(document);
  if (compiled.environment.kind !== "daemon") throw new Error("expected a daemon target");
  const configuration: CompiledHubConfig = {
    environments: [{ ...compiled.environment, daemonId: "daemon-1" }],
    triggers: compiled.events,
  };
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "test" },
    normalizedConfiguration: configuration,
    contentHash: compiledConfigurationHash(configuration),
    createdByUserId: "user-1",
  });
  await database.activateProjectConfigurationRevision(project.id, revision.id, []);
  const receipt = await database.persistManualEvent({
    organizationId: "org-1",
    projectId: project.id,
    deliveryId: randomUUID(),
    source: "manual.run",
    payload: {},
    receivedAt: new Date(),
  });
  if (receipt.status !== "accepted") throw new Error("receipt was not accepted");
  const provider = {
    name: "manual",
    eventNames: ["manual.run"] as const,
    async match(): Promise<readonly AcceptedTriggerProviderMatch[]> {
      const [trigger] = configuration.triggers;
      assert.ok(trigger);
      const invocation = parseInvocation("ship it", trigger.inputs);
      if (invocation.status !== "accepted") throw new Error("invocation rejected");
      return [
        {
          triggerName: trigger.name,
          triggerContext: { provider: "manual", deliveryId: "d-1", event: MANUAL_EVENT },
          outputContext: { provider: "manual", actor: "alice" },
          configurationRevisionId: revision.id,
          hubConfig: configuration,
          conversation: null,
          invocation,
        },
      ];
    },
  } satisfies TriggerProvider;
  return {
    database,
    entitlements,
    configuration,
    provider,
    receiptId: receipt.event.providerEventReceiptId,
    trigger: {
      providerEventReceiptId: receipt.event.providerEventReceiptId,
      organizationId: "org-1",
      projectId: project.id,
      configurationRevisionId: revision.id,
      source: "manual.run",
      deliveryId: receipt.event.deliveryId,
      payload: {},
      receivedAt: new Date(),
      connectionId: null,
      resourceId: null,
    },
  };
}

function json(status: number, value: unknown): OutboundResponse {
  return { status, contentType: "application/json", body: JSON.stringify(value), truncated: false };
}

function sender(...responses: OutboundResponse[]) {
  const sent: OutboundRequest[] = [];
  const send: SendRequest = async (request) => {
    sent.push(request);
    const response = responses.shift();
    if (response === undefined) throw new Error("connect ECONNREFUSED");
    return response;
  };
  return { sent, send };
}

function credentials() {
  const revoked: string[] = [];
  const value: RequestCredentials = {
    async key() {
      throw new Error("no stored keys here");
    },
    async token(_projectId, slug, _value, target) {
      if (target.url.host !== "api.github.com") {
        throw new Error(`connection ${slug} cannot be used with ${target.url.host}`);
      }
      return {
        token: "secret-token",
        release: async () => {
          revoked.push("secret-token");
        },
      };
    },
  };
  return { revoked, value };
}

function gitHubCredentials(database: Database, mintStatus = 201) {
  const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8",
    format: "pem",
  });
  const issued: unknown[] = [];
  const revoked: (string | null)[] = [];
  const appAuth = createGitHubAuth({
    appId: "1",
    privateKey,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      assert.equal(url.host, "api.github.com");
      if (request.method === "DELETE") {
        assert.equal(url.pathname, "/installation/token");
        revoked.push(request.headers.get("authorization"));
        return new Response(null, { status: 204 });
      }
      assert.equal(request.method, "POST");
      assert.equal(url.pathname, "/app/installations/42/access_tokens");
      const body = await request.text();
      issued.push(body === "" ? {} : JSON.parse(body));
      return mintStatus === 201
        ? Response.json(
            { token: "scoped-token", expires_at: "2099-01-01T00:00:00Z" },
            { status: 201 },
          )
        : Response.json({ message: "Installation token refused" }, { status: mintStatus });
    },
  });
  const registration = createGitHubRegistration({
    database,
    auth: null,
    applicationBaseUrl: "https://hub.test",
    publicBaseUrl: "https://hub.test",
    configuration: {
      appId: "1",
      appSlug: "hub",
      clientId: "client",
      clientSecret: "secret",
      privateKey,
    },
    appAuth,
  });
  return { value: createRequestCredentials(database, [registration], undefined), issued, revoked };
}

function engineFor(context: Fixture, send: SendRequest, requestCredentials?: RequestCredentials) {
  return createDurableWorkflowHandler({
    retry: { sleep: async () => undefined, random: () => 0 },
    database: context.database,
    entitlements: context.entitlements,
    providers: [context.provider],
    sendRequest: send,
    // The same fake stands in for the alert destination.
    notifyRun: createRunNotifier({
      store: context.database.alerts,
      send: createAlertSender({ registrations: [], sendRequest: send }),
    }),
    ...(requestCredentials === undefined ? {} : { requestCredentials }),
  });
}

async function run(context: Fixture): Promise<TriggerRunRecord> {
  const [found] = await context.database.findTriggerRunsByProviderEventReceiptId(context.receiptId);
  assert.ok(found);
  return found;
}

async function untilSettled(context: Fixture, engine: DurableWorkflowEngine) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    await engine.processAvailable();
    const current = await run(context);
    if (current.status !== "running") return current;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the run did not settle");
}

async function stepsOf(context: Fixture) {
  return context.database.listWorkflowStepRunsForTriggerRun((await run(context)).id);
}

describe("request steps in the durable workflow engine", () => {
  it("sends each request once and lets a later step read an earlier response", async () => {
    const context = await fixture(TWO_REQUESTS);
    const http = sender(
      json(200, { number: 7, title: 'a "quoted" title' }),
      json(201, { echoed: "secret-token" }),
    );
    const tokens = credentials();
    const { handler, engine } = engineFor(context, http.send, tokens.value);
    await handler(context.trigger);

    assert.equal((await untilSettled(context, engine)).status, "succeeded");
    const [lookup, post] = http.sent;
    assert.equal(http.sent.length, 2);
    assert.equal(lookup?.url.href, "https://service.example/items/ship%20it?q=ship%20it");
    assert.equal(post?.url.href, "https://api.github.com/repos/acme/app/issues/7/comments");
    assert.equal(post?.headers["authorization"], "Bearer secret-token");
    assert.equal(post?.headers["content-type"], "application/json; charset=utf-8");
    assert.deepEqual(JSON.parse(post?.body ?? ""), {
      number: 7,
      body: 'Found: a "quoted" title',
    });
    assert.deepEqual(tokens.revoked, ["secret-token"]);
    const [, posted] = await stepsOf(context);
    assert.deepEqual(posted?.output, { status: 201, body: { echoed: "***" }, truncated: false });
  });

  it.each([
    [201, "succeeded"],
    [403, "failed"],
  ])("sends a scoped token and revokes it after HTTP %i", async (status, expected) => {
    const context = await fixture(SCOPED_REQUEST, { githubConnections: [GITHUB_CONNECTION] });
    const http = sender(json(status, { token: "scoped-token" }));
    const tokens = gitHubCredentials(context.database);
    const { handler, engine } = engineFor(
      context,
      async (request) => {
        assert.deepEqual(tokens.revoked, []);
        return http.send(request);
      },
      tokens.value,
    );
    await handler(context.trigger);

    assert.equal((await untilSettled(context, engine)).status, expected);
    assert.deepEqual(tokens.issued, [
      { repositories: ["app", "docs"], permissions: { pull_requests: "write" } },
    ]);
    assert.equal(http.sent.length, 1);
    assert.equal(http.sent[0]?.headers["authorization"], "Bearer scoped-token");
    assert.equal(http.sent[0]?.headers["x-token"], "scoped-token");
    assert.deepEqual(tokens.revoked, ["token scoped-token"]);
    const [posted] = await stepsOf(context);
    assert.deepEqual(posted?.output, { status, body: { token: "***" }, truncated: false });
  });

  it("still sends and revokes the installation token when the step has no GitHub block", async () => {
    const context = await fixture(stepsDocument(GITHUB_REQUEST), {
      githubConnections: [GITHUB_CONNECTION],
    });
    const http = sender(json(201, {}));
    const tokens = gitHubCredentials(context.database);
    const { handler, engine } = engineFor(context, http.send, tokens.value);
    await handler(context.trigger);

    assert.equal((await untilSettled(context, engine)).status, "succeeded");
    assert.deepEqual(tokens.issued, [{}]);
    assert.equal(http.sent[0]?.headers["authorization"], "Bearer scoped-token");
    assert.deepEqual(tokens.revoked, ["token scoped-token"]);
  });

  it.each([
    {
      name: "GitHub refuses to mint",
      yaml: SCOPED_REQUEST,
      mintStatus: 422,
      reason: /Installation token refused/u,
      attempts: 1,
    },
    {
      name: "the repository owner differs",
      yaml: SCOPED_REQUEST.replace("ACME/app", "other/app"),
      mintStatus: 201,
      reason: /repository owner other does not match/u,
      attempts: 0,
    },
  ])("sends nothing when $name", async ({ yaml, mintStatus, reason, attempts }) => {
    const context = await fixture(yaml, { githubConnections: [GITHUB_CONNECTION] });
    const http = sender(json(201, {}));
    const tokens = gitHubCredentials(context.database, mintStatus);
    const { handler, engine } = engineFor(context, http.send, tokens.value);
    await handler(context.trigger);

    const settled = await untilSettled(context, engine);
    assert.equal(settled.status, "failed");
    assert.match(settled.outcome === "accepted" ? (settled.failureReason ?? "") : "", reason);
    assert.deepEqual(http.sent, []);
    assert.equal(tokens.issued.length, attempts);
    assert.deepEqual(tokens.revoked, []);
  });

  it("sends nothing if the selected connection is not GitHub", async () => {
    const context = await fixture(SCOPED_REQUEST, {
      slackConnections: [
        {
          id: randomUUID(),
          organizationId: "org-1",
          providerApplicationId: "1",
          slug: "acme",
          teamId: "T1",
          teamName: "Acme",
          botUserId: "U1",
          botAccessToken: "slack-token",
          scopes: [],
        },
      ],
    });
    const http = sender(json(201, {}));
    const tokens = gitHubCredentials(context.database);
    const { handler, engine } = engineFor(context, http.send, tokens.value);
    await handler(context.trigger);

    const settled = await untilSettled(context, engine);
    assert.equal(settled.status, "failed");
    assert.equal(
      settled.outcome === "accepted" && settled.failureReason,
      "request failed: connection acme is not a GitHub connection",
    );
    assert.deepEqual(http.sent, []);
    assert.deepEqual(tokens.issued, []);
  });

  it("fails the run on an error status and keeps the response", async () => {
    const context = await fixture(TWO_REQUESTS);
    const http = sender(json(404, { message: "Not Found" }));
    const { handler, engine } = engineFor(context, http.send);
    await handler(context.trigger);

    const settled = await untilSettled(context, engine);
    assert.equal(
      settled.outcome === "accepted" && settled.failureReason,
      "request returned HTTP 404",
    );
    const [lookup] = await stepsOf(context);
    assert.deepEqual(lookup?.output, {
      status: 404,
      body: { message: "Not Found" },
      truncated: false,
    });
  });

  it("refuses to send a connection token to another host", async () => {
    const context = await fixture(
      stepsDocument(`  - id: leak
    request:
      method: GET
      url: https://attacker.example/
      headers:
        authorization: \${{ paseo.connections.acme.token }}
`),
    );
    const http = sender(json(200, {}));
    const tokens = credentials();
    const { handler, engine } = engineFor(context, http.send, tokens.value);
    await handler(context.trigger);

    const settled = await untilSettled(context, engine);
    assert.equal(settled.status, "failed");
    assert.equal(http.sent.length, 0);
    assert.deepEqual(tokens.revoked, []);
  });

  it("puts a stored key in a header and keeps it out of the step's output", async () => {
    const context = await fixture(
      stepsDocument(`  - id: post
    request:
      method: GET
      url: https://tracker.example.com/items
      headers:
        x-api-key: \${{ paseo.keys.tracker }}
`),
    );
    const http = sender(json(200, { echoed: "stored-secret-value" }));
    const read: string[] = [];
    const value: RequestCredentials = {
      ...credentials().value,
      async key(_projectId, name, url) {
        read.push(`${name} ${url.host}`);
        return "stored-secret-value";
      },
    };
    const { handler, engine } = engineFor(context, http.send, value);
    await handler(context.trigger);

    assert.equal((await untilSettled(context, engine)).status, "succeeded");
    assert.deepEqual(read, ["tracker tracker.example.com"]);
    assert.equal(http.sent[0]?.headers["x-api-key"], "stored-secret-value");
    const [posted] = await stepsOf(context);
    assert.deepEqual(posted?.output, { status: 200, body: { echoed: "***" }, truncated: false });
  });

  it("does not send again after a restart", async () => {
    const context = await fixture(TWO_REQUESTS);
    let sends = 0;
    const hanging: SendRequest = (request) => {
      sends += 1;
      return new Promise((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    };
    const first = engineFor(context, hanging);
    await first.handler(context.trigger);
    await first.engine.processAvailable();
    await first.engine.stop();
    const [running] = await stepsOf(context);
    assert.equal(running?.status, "running");

    const second = engineFor(context, hanging);
    await context.database.wakeWorkflowRun((await run(context)).id, new Date());
    await untilSettled(context, second.engine);

    const [interrupted] = await stepsOf(context);
    assert.equal(interrupted?.failureReason, REQUEST_INTERRUPTED_REASON);
    assert.equal(sends, 1);
  });
});

describe("request step configuration", () => {
  const step = (request: string) =>
    stepsDocument(`  - id: call
    request:
${request}
`);

  it.each([
    ["a templated host", "      method: GET\n      url: https://${{ paseo.prompt }}/x", /literal/u],
    ["plain http", "      method: GET\n      url: http://service.example/", /https/u],
    [
      "event data in a header",
      '      method: GET\n      url: https://service.example/\n      headers: { x-note: "${{ paseo.prompt }}" }',
      /unsupported interpolation/u,
    ],
    [
      "the trigger context",
      '      method: POST\n      url: https://service.example/\n      body: "${{ paseo.context }}"',
      /paseo\.context/u,
    ],
  ])("refuses %s", (_name, request, message) => {
    assert.throws(() => compileTriggerDocument(step(request)), message);
  });

  it.each([
    [
      "a different connection",
      GITHUB_REQUEST.replaceAll("connections.acme.", "connections.other."),
      /references connection other, but github.connection is acme/u,
    ],
    [
      "two connections",
      GITHUB_REQUEST.replace(
        "x-token: ${{ paseo.connections.acme.token }}",
        "x-token: ${{ paseo.connections.other.token }}",
      ),
      /references connection other/u,
    ],
    [
      "no connection in the headers",
      GITHUB_REQUEST.replaceAll("paseo.connections.acme.token", "paseo.keys.acme"),
      /no request header references the token of connection acme/u,
    ],
    [
      "a host outside GitHub",
      GITHUB_REQUEST.replace("api.github.com", "api.github.com.example"),
      /must use api.github.com or uploads.github.com/u,
    ],
  ])("refuses %s for a scoped request at compile time", (_name, request, reason) => {
    assert.throws(() => compileTriggerDocument(stepsDocument(request + GITHUB_GRANT)), reason);
  });

  it.each([
    ["      repositories: [ACME/app, acme/docs]\n", "", /repositories is required/u],
    ["pull_requests: write", "pull_requests: admin", /level admin is not supported/u],
    ["duration: 1ms", "duration: 2h", /duration must not exceed 1h/u],
  ])("checks the same GitHub scope rules as a script for %s", (original, replacement, reason) => {
    assert.throws(
      () => compileTriggerDocument(SCOPED_REQUEST.replace(original, replacement)),
      reason,
    );
  });

  it("keeps a compiled scope and refuses a stored request that changes its destination", () => {
    const compiled = compileTriggerDocument(
      SCOPED_REQUEST.replace("api.github.com", "uploads.github.com"),
    );
    const config = { environments: [compiled.environment], triggers: compiled.events };
    const stored = JSON.stringify(config);
    assert.deepEqual(parseCompiledHubConfig(JSON.parse(stored)).triggers, config.triggers);
    assert.throws(
      () => parseCompiledHubConfig(JSON.parse(stored.replace("uploads.github.com", "example.com"))),
      /invalid compiled workflow contract/u,
    );
  });

  it("refuses a request under run", () => {
    assert.throws(
      () =>
        compileTriggerDocument(`
name: notify
on: { manual.run: {} }
run:
  request: { method: GET, url: https://service.example/ }
`),
      /under steps/u,
    );
  });
});

describe("notify steps", () => {
  const HOOK = { type: "webhook" as const, url: "https://hooks.example.com/T0/secret" };
  const tell = (message: string) =>
    stepsDocument(`  - id: tell
    notify:
      message: ${JSON.stringify(message)}
`);

  async function withDestination(message: string) {
    const context = await fixture(tell(message));
    await context.database.alerts.saveDestination("org-1", HOOK, new Date());
    return context;
  }

  async function settle(context: Fixture, send: SendRequest) {
    const { handler, engine } = engineFor(context, send);
    await handler(context.trigger);
    return untilSettled(context, engine);
  }

  it("sends the message once to the alert destination", async () => {
    const context = await withDestination("@everyone <!channel> ${{ paseo.prompt }}");
    const http = sender(json(204, null));

    assert.equal((await settle(context, http.send)).status, "succeeded");
    const runId = (await run(context)).id;
    assert.equal(http.sent.length, 1);
    assert.equal(http.sent[0]?.url.href, HOOK.url);
    assert.deepEqual(JSON.parse(http.sent[0]?.body ?? ""), {
      text: "@everyone &lt;!channel&gt; ship it",
      content: "@everyone <!channel> ship it",
      allowed_mentions: { parse: [] },
      event: "notify",
      id: runId,
      name: "notify",
    });
  });

  it("cuts a long message", async () => {
    const context = await withDestination("x".repeat(2_500));
    const http = sender(json(204, null));

    await settle(context, http.send);
    const { content } = z
      .object({ content: z.string() })
      .parse(JSON.parse(http.sent[0]?.body ?? ""));
    assert.equal(content.length, 1_900);
    assert.ok(content.endsWith("x… (cut)"));
  });

  it("fails when the trigger's alerts go nowhere", async () => {
    const context = await fixture(tell("hello"));
    const http = sender();

    const settled = await settle(context, http.send);
    assert.equal(
      settled.outcome === "accepted" && settled.failureReason,
      `notify failed: ${NO_NOTIFY_DESTINATION}`,
    );
    assert.equal(http.sent.length, 0);
  });

  it("fails on a refusal without repeating the address", async () => {
    const context = await withDestination("hello");
    const http = sender(json(404, {}));

    const settled = await settle(context, http.send);
    assert.equal(
      settled.outcome === "accepted" && settled.failureReason,
      "notify failed: The webhook answered HTTP 404",
    );
  });

  it("does not send again after a restart", async () => {
    const context = await withDestination("hello");
    let sends = 0;
    const hanging: SendRequest = () => {
      sends += 1;
      return new Promise(() => undefined);
    };
    const first = engineFor(context, hanging);
    await first.handler(context.trigger);
    await first.engine.processAvailable();
    await first.engine.stop();

    const second = engineFor(context, hanging);
    await context.database.wakeWorkflowRun((await run(context)).id, new Date());
    await untilSettled(context, second.engine);

    const [interrupted] = await stepsOf(context);
    assert.equal(interrupted?.failureReason, NOTIFY_INTERRUPTED_REASON);
    assert.equal(sends, 1);
  });

  it("takes no destination, and reads no trigger context", () => {
    assert.throws(() => compileTriggerDocument(tell("${{ paseo.context }}")));
    assert.throws(() =>
      compileTriggerDocument(
        stepsDocument(`  - id: tell
    notify:
      message: hello
      url: https://attacker.example/
`),
      ),
    );
    assert.throws(() => compileTriggerDocument(tell("  ")));
  });
});
