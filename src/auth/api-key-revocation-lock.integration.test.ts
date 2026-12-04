import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "vitest";
import { createDatabase } from "../db/pg.js";
import { embeddedDatabaseRuntime, type DatabaseRuntimeBundle } from "../db/runtime/index.js";
import { OrganizationApiKeys } from "./api-keys.js";

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function startFixture() {
  const directory = await mkdtemp(join(tmpdir(), "hub-api-key-lock-"));
  const bundle: DatabaseRuntimeBundle = await embeddedDatabaseRuntime(directory);
  cleanup = async () => {
    await bundle.runtime.close();
    await rm(directory, { recursive: true, force: true });
  };
  await bundle.runtime.migrate();
  await bundle.runtime.query(
    `insert into organization (id, name, slug) values ('org', 'Org', 'org')`,
  );
  await bundle.runtime.query(
    `insert into "user" (id, name, email, email_verified) values ('creator', 'C', 'c@example.test', true)`,
  );
  const keys = new OrganizationApiKeys(bundle.runtime, bundle.locks);
  const created = await keys.create({
    organizationId: "org",
    createdByUserId: "creator",
    name: "Key",
    scopes: ["daemons:enroll"],
  });
  const database = createDatabase(bundle.runtime, bundle.locks);
  return { bundle, keys, created, database };
}

it("refuses a token redemption that read its clock before the demotion committed", async () => {
  const { bundle, keys, created, database } = await startFixture();
  const verifier = `verifier-${randomUUID()}`;
  assert.equal(
    await database.issueEnrollmentToken({
      id: randomUUID(),
      verifier,
      organizationId: "org",
      issuedByApiKeyId: created.summary.id,
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
    }),
    true,
  );
  // The request reads its clock, then waits; the demotion commits before its update runs.
  const capturedClock = new Date();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await bundle.runtime.transaction(async (client) => {
    await keys.revokeForCreator("org", "creator", client);
    // An expiry at the revocation's own timestamp still looks live to the earlier clock, so only
    // the issuer's revoked state can refuse the token.
    const expiry = await client.query<{ live: boolean }>(
      `update daemon_enrollment_tokens set expires_at = now() where verifier = $1
       returning expires_at > $2::timestamptz as live`,
      [verifier, capturedClock],
    );
    assert.deepEqual(expiry.rows, [{ live: true }]);
  });

  const daemon = await database.enrollDaemon({
    daemonId: randomUUID(),
    idempotencyKey: randomUUID(),
    tokenVerifier: verifier,
    serverId: randomUUID(),
    daemonPublicKey: "public-key",
    credentialVerifier: "credential-verifier",
    permissions: ["hub.execute"],
    now: capturedClock,
  });

  assert.equal(daemon, undefined);
}, 20_000);

it("leaves a key that already expired as it was when its creator loses access", async () => {
  const { bundle, keys, created } = await startFixture();
  await bundle.runtime.query(
    `update organization_api_keys set expires_at = now() - interval '1 hour' where id = $1`,
    [created.summary.id],
  );
  await bundle.runtime.transaction((client) => keys.revokeForCreator("org", "creator", client));
  const row = await bundle.runtime.query<{
    revoked_at: string | null;
    revoked_reason: string | null;
  }>(`select revoked_at, revoked_reason from organization_api_keys where id = $1`, [
    created.summary.id,
  ]);
  assert.deepEqual(row.rows, [{ revoked_at: null, revoked_reason: null }]);
}, 20_000);

it("finishes a demotion that overlaps enrollment issuance for the same key in PGlite", async () => {
  const { bundle, keys, created, database } = await startFixture();

  // The request that issues the token is its own async chain, outside the demotion's transaction.
  let startIssuance!: () => void;
  const issuance = new Promise<void>((resolve) => {
    startIssuance = resolve;
  }).then(() =>
    database.issueEnrollmentToken({
      id: randomUUID(),
      verifier: `verifier-${randomUUID()}`,
      organizationId: "org",
      issuedByApiKeyId: created.summary.id,
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
    }),
  );
  await bundle.runtime.transaction(async (client) => {
    startIssuance();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await keys.revokeForCreator("org", "creator", client);
  });

  assert.equal(await issuance, false);
}, 20_000);
