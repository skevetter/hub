import assert from "node:assert/strict";
import { afterAll, beforeAll, describe, it } from "vitest";
import { apiKeyCreateSchema } from "../auth/api-key-contract.js";
import { revokeKeysOfDeletedTriggers } from "../auth/deleted-trigger-keys.js";
import { createKeyCipher } from "../stored-keys/cipher.js";
import { testSigningSettings, webhookFixture } from "./test-utils/webhook-fixture.js";

type Hub = Awaited<ReturnType<typeof webhookFixture>>;

async function providedSigner(hub: Hub, targetTriggerId: string) {
  const authentication = {
    mode: "hmac",
    profile: "stripe",
    targetTriggerId,
    secretSource: "provided",
    secret: "whsec_stripeEndpointSecret",
  } as const;
  const input = apiKeyCreateSchema.parse({
    name: "Provided",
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

async function revoked(hub: Hub, ids: readonly string[]): Promise<boolean[]> {
  const keys = await hub.keys.list("webhook-a");
  return ids.map((id) => keys.find((key) => key.id === id)?.revokedAt !== null);
}

async function storedSecrets(hub: Hub, id: string): Promise<number> {
  const { rows } = await hub.runtime.query<{ count: number }>(
    `select ((select count(*) from organization_webhook_secrets where api_key_id = $1)
           + (select count(*) from webhook_provided_secrets where api_key_id = $1))::int as count`,
    [id],
  );
  return rows[0]?.count ?? 0;
}

function bearer(hub: Hub, trigger: string) {
  return hub.createKey(["events:send"], { actor: "sender", allowedTriggers: [trigger] });
}

async function webhookKeys(hub: Hub, name: string) {
  const trigger = await hub.save(name);
  const signed = await hub.createSigner(trigger.id);
  const provided = await providedSigner(hub, trigger.id);
  const webhook = await bearer(hub, name);
  return {
    trigger,
    signedIds: [signed.summary.id, provided.summary.id],
    ids: [signed.summary.id, provided.summary.id, webhook.summary.id],
    webhook,
  };
}

describe("keys of a deleted trigger", () => {
  let hub: Hub;

  beforeAll(async () => {
    hub = await webhookFixture(
      {},
      { signing: testSigningSettings(), cipher: createKeyCipher("k".repeat(32)) },
    );
  });

  afterAll(async () => {
    await hub.close();
  });

  const deliver = (trigger: string, secret: string) =>
    hub.send(trigger, { message: "go" }, { secret });

  it("are revoked with their stored secrets, and no other key is", async () => {
    const gone = await webhookKeys(hub, "gone");
    const kept = await webhookKeys(hub, "kept");
    const shared = await hub.createKey(["events:send"], {
      actor: "sender",
      allowedTriggers: ["gone", "kept"],
    });
    const reader = await hub.createKey(["events:send", "runs:read"], {
      actor: "sender",
      allowedTriggers: ["gone"],
    });

    await hub.database.deleteOrganizationTrigger("webhook-a", gone.trigger.id);

    assert.deepEqual(await revoked(hub, gone.ids), [true, true, true]);
    assert.deepEqual(await revoked(hub, kept.ids), [false, false, false]);
    assert.deepEqual(await revoked(hub, [shared.summary.id, reader.summary.id]), [false, false]);
    for (const id of gone.signedIds) assert.equal(await storedSecrets(hub, id), 0);
    for (const id of kept.signedIds) assert.equal(await storedSecrets(hub, id), 1);

    await hub.save("gone");
    assert.equal((await deliver("gone", gone.webhook.secret)).status, 401);
  });

  it("left behind by an earlier delete are revoked unless the name is in use again", async () => {
    const orphaned = await webhookKeys(hub, "orphaned");
    const reused = await webhookKeys(hub, "reused");
    // What a build that did not revoke on delete leaves behind.
    await hub.runtime.query(
      `update organization_triggers set deleted_at = clock_timestamp(), deleted_name = name,
         name = 'deleted:' || id, enabled = false, active_revision_id = null
       where id = any($1::uuid[])`,
      [[orphaned.trigger.id, reused.trigger.id]],
    );
    await hub.save("reused");
    const later = await bearer(hub, "orphaned");

    await hub.runtime.transaction((client) => revokeKeysOfDeletedTriggers(hub.locks, client));

    assert.deepEqual(await revoked(hub, orphaned.ids), [true, true, true]);
    // The bearer key names the trigger only, so it now belongs to the new one.
    assert.deepEqual(await revoked(hub, reused.ids), [true, true, false]);
    assert.deepEqual(await revoked(hub, [later.summary.id]), [false]);
  });

  it("are not mistaken for the keys of a live, renamed or future trigger", async () => {
    const off = await webhookKeys(hub, "off");
    await hub.save("off", { triggerId: off.trigger.id, enabled: false });
    const renamed = await webhookKeys(hub, "before-rename");
    await hub.save("after-rename", { triggerId: renamed.trigger.id });
    const neverExisted = await bearer(hub, "never-existed");
    const early = await bearer(hub, "made-later");
    const elsewhere = await hub.createKey(
      ["events:send"],
      { actor: "sender", allowedTriggers: ["before-rename"] },
      "webhook-b",
    );
    // Later triggers take the freed name and the awaited one, and are deleted by an older build.
    const successor = await hub.save("before-rename");
    const madeLater = await hub.save("made-later");
    await hub.runtime.query(
      `update organization_triggers set deleted_at = clock_timestamp(), deleted_name = name,
         name = 'deleted:' || id, enabled = false, active_revision_id = null
       where id = any($1::uuid[])`,
      [[successor.id, madeLater.id]],
    );

    await hub.runtime.transaction((client) => revokeKeysOfDeletedTriggers(hub.locks, client));

    assert.deepEqual(await revoked(hub, off.ids), [false, false, false]);
    assert.deepEqual(await revoked(hub, renamed.ids), [false, false, false]);
    assert.deepEqual(await revoked(hub, [neverExisted.summary.id, early.summary.id]), [
      false,
      false,
    ]);
    const other = await hub.keys.list("webhook-b");
    assert.equal(other.find((key) => key.id === elsewhere.summary.id)?.revokedAt, null);
  });
});
