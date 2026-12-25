import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, it } from "vitest";
import { apiKeyCreateSchema, type SignatureProfile } from "../auth/api-key-contract.js";
import { createKeyCipher } from "../stored-keys/cipher.js";
import { signerUrl } from "../webhooks/contract.js";
import { ProblemSchema, ReceivedWebhookSchema } from "./contracts.js";
import { testSigningSettings, webhookFixture } from "./test-utils/webhook-fixture.js";

type Hub = Awaited<ReturnType<typeof webhookFixture>>;

interface Scheme {
  profile: SignatureProfile;
  header?: string;
  prefix?: string;
  secretSource?: "generated" | "provided";
  secret?: string;
}

interface Sent {
  secret: string;
  body: string;
  /** Seconds since the epoch, for the profiles that sign one. */
  at: number;
  id: string;
}

const standardSecret = "whsec_" + Buffer.alloc(32, 7).toString("base64");

function hex(key: string | Buffer, value: string): string {
  return createHmac("sha256", key).update(value).digest("hex");
}

const profiles: {
  name: string;
  scheme: Scheme;
  timestamped?: true;
  headers: (sent: Sent) => Record<string, string>;
}[] = [
  {
    name: "a hex HMAC in a chosen header",
    scheme: { profile: "hmac_sha256_hex", header: "Sentry-Hook-Signature" },
    headers: ({ secret, body }) => ({ "sentry-hook-signature": hex(secret, body) }),
  },
  {
    name: "a prefixed hex HMAC among several values",
    scheme: {
      profile: "hmac_sha256_hex",
      header: "X-PagerDuty-Signature",
      prefix: "v1=",
      secretSource: "provided",
      secret: "pagerduty-provided-secret",
    },
    headers: ({ secret, body }) => ({
      "x-pagerduty-signature": `v1=${"0".repeat(64)},v1=${hex(secret, body)}`,
    }),
  },
  {
    name: "a shared token",
    scheme: { profile: "shared_token", header: "X-Gitlab-Token" },
    // GitLab also sends its own retry id, which is not Hub's delivery key.
    headers: ({ secret, id }) => ({ "x-gitlab-token": secret, "idempotency-key": id }),
  },
  {
    name: "a Stripe signature",
    scheme: { profile: "stripe", secretSource: "provided", secret: "whsec_stripeEndpointSecret" },
    timestamped: true,
    headers: ({ secret, body, at }) => ({
      "stripe-signature": `t=${at},v1=${"0".repeat(64)},v1=${hex(secret, `${at}.${body}`)}`,
    }),
  },
  {
    name: "a Standard Webhooks signature",
    scheme: { profile: "standard_webhooks", secretSource: "provided", secret: standardSecret },
    timestamped: true,
    headers: ({ secret, body, at, id }) => {
      const key = Buffer.from(secret.slice("whsec_".length), "base64");
      const signature = createHmac("sha256", key).update(`${id}.${at}.${body}`).digest("base64");
      return {
        "webhook-id": id,
        "webhook-timestamp": String(at),
        "webhook-signature": `v1,${Buffer.alloc(32).toString("base64")} v1,${signature}`,
      };
    },
  },
];

async function createKey(hub: Hub, targetTriggerId: string, scheme: Scheme) {
  const authentication = { mode: "hmac", targetTriggerId, ...scheme } as const;
  const input = apiKeyCreateSchema.parse({
    name: "Sender",
    actor: "sender",
    scopes: ["events:send"],
    authentication,
  });
  return hub.runtime.transaction((client) =>
    hub.keys.createSigned({
      client,
      organizationId: "webhook-a",
      createdByUserId: "webhook-owner",
      input,
      authentication,
    }),
  );
}

function send(hub: Hub, keyId: string, body: string, headers: Record<string, string>) {
  return hub.application.publicApi.handle(
    new Request(signerUrl("http://hub.test", "build-finished", keyId), {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    }),
  );
}

async function received(response: Response, status: number) {
  assert.equal(response.status, status, await response.clone().text());
  const value = ReceivedWebhookSchema.parse(await response.json());
  assert.ok("triggerRunId" in value);
  return value;
}

async function refused(response: Response) {
  assert.equal(response.status, 401, await response.clone().text());
  assert.equal(ProblemSchema.parse(await response.json()).code, "unauthorized");
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

describe("signed webhook profiles", () => {
  let hub: Hub;
  let targetId: string;

  beforeAll(async () => {
    hub = await webhookFixture(
      {},
      { signing: testSigningSettings(), cipher: createKeyCipher("k".repeat(32)) },
    );
    targetId = (await hub.save()).id;
  });

  afterAll(async () => hub?.close());

  it.each(profiles)("starts one run for $name", async ({ scheme, headers, timestamped }) => {
    const key = await createKey(hub, targetId, scheme);
    const secret = key.signingSecret ?? scheme.secret ?? "";
    const body = JSON.stringify({ message: `sent to ${key.summary.id}`, status: "failed" });
    const sent = { secret, body, at: now(), id: `msg_${key.summary.id}` };
    const valid = headers(sent);

    await refused(await send(hub, key.summary.id, body, headers({ ...sent, secret: "wrong-one" })));
    await refused(await send(hub, key.summary.id, body, {}));
    const malformed = Object.fromEntries(
      Object.keys(valid).map((name) => [name, "not a signature"]),
    );
    await refused(await send(hub, key.summary.id, body, malformed));
    if (scheme.profile !== "shared_token") {
      await refused(await send(hub, key.summary.id, `${body} `, valid));
    }
    if (timestamped === true) {
      for (const at of [now() - 360, now() + 360]) {
        await refused(await send(hub, key.summary.id, body, headers({ ...sent, at })));
      }
    }

    const first = await received(await send(hub, key.summary.id, body, valid), 202);
    const retry = await received(
      await send(hub, key.summary.id, body, headers({ ...sent, at: now() - 1 })),
      200,
    );
    assert.equal(retry.triggerRunId, first.triggerRunId);
    assert.equal(retry.duplicate, true);
  });

  it("keeps a provided secret encrypted and replaces it at once", async () => {
    const secret = "sender-made-secret-one";
    const next = "sender-made-secret-two";
    const key = await createKey(hub, targetId, {
      profile: "hmac_sha256_hex",
      header: "Linear-Signature",
      secretSource: "provided",
      secret,
    });
    assert.equal(key.signingSecret, undefined);
    assert.doesNotMatch(JSON.stringify(await hub.keys.list("webhook-a")), /sender-made/u);
    const stored = await hub.runtime.query<{ ciphertext: string }>(
      "select ciphertext from webhook_provided_secrets where api_key_id = $1",
      [key.summary.id],
    );
    assert.equal(stored.rows.length, 1);
    assert.doesNotMatch(stored.rows[0]?.ciphertext ?? "", /sender-made/u);
    await hub.keys.signing.checkReadiness();

    await hub.runtime.transaction((client) =>
      hub.keys.signing.replaceProvided(client, "webhook-a", { id: key.summary.id, secret: next }),
    );
    const body = '{"message":"after replacement","status":"failed"}';
    await refused(await send(hub, key.summary.id, body, { "linear-signature": hex(secret, body) }));
    await received(
      await send(hub, key.summary.id, body, { "linear-signature": hex(next, body) }),
      202,
    );

    await hub.keys.revoke("webhook-a", key.summary.id);
    const left = await hub.runtime.query(
      "select 1 from webhook_provided_secrets where api_key_id = $1",
      [key.summary.id],
    );
    assert.equal(left.rows.length, 0);
    await refused(await send(hub, key.summary.id, body, { "linear-signature": hex(next, body) }));
  });

  it("refuses a provided secret without a secrets key", async () => {
    const without = await webhookFixture({}, { signing: testSigningSettings() });
    try {
      const target = await without.save();
      await assert.rejects(
        createKey(without, target.id, {
          profile: "stripe",
          secretSource: "provided",
          secret: "whsec_stripeEndpointSecret",
        }),
        /stored_keys_off/u,
      );
    } finally {
      await without.close();
    }
  });

  it.each([
    { profile: "shared_token" },
    { profile: "shared_token", header: "Authorization" },
    { profile: "shared_token", header: "X Token" },
    { profile: "stripe" },
    { profile: "stripe", secretSource: "provided" },
    { profile: "github_sha256", secretSource: "provided", secret: "long-enough-secret" },
    { profile: "shared_token", header: "X-Token", prefix: "v1=" },
    { profile: "standard_webhooks", secretSource: "provided", secret: "whsec_not base64!" },
  ] as const)("refuses the key settings %j", (scheme) => {
    const parsed = apiKeyCreateSchema.safeParse({
      name: "Sender",
      scopes: ["events:send"],
      authentication: {
        mode: "hmac",
        targetTriggerId: "f83dc934-02a0-4849-8de7-699110be24ed",
        ...scheme,
      },
    });
    assert.equal(parsed.success, false);
  });
});
