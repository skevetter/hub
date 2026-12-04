import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, it } from "vitest";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { testPostgresContainer } from "../test-utils/postgres-container.js";
import {
  createDatabase,
  createPostgresQueryRuntime,
  testDatabaseLocks,
  testDatabaseRuntime,
} from "../db/test-utils/runtime.js";
import type { Database } from "../db/types.js";
import { OrganizationApiKeys } from "./api-keys.js";

const WAIT_MS = 400;

describe("enrollment token redemption against API-key revocation", () => {
  let postgres: StartedPostgreSqlContainer;
  let database: Database;
  let holder: Awaited<ReturnType<typeof createPostgresQueryRuntime>>;
  let keys: OrganizationApiKeys;

  beforeAll(async () => {
    postgres = await testPostgresContainer().start();
    const url = postgres.getConnectionUri();
    database = await createDatabase(url);
    holder = await createPostgresQueryRuntime(url);
    await holder.query(`
      insert into organization (id, name, slug) values ('org', 'Org', 'org');
      insert into "user" (id, name, email, email_verified) values
        ('creator', 'Creator', 'creator@example.test', true);
      insert into member (id, organization_id, user_id, role) values
        ('member-creator', 'org', 'creator', 'admin');
    `);
    keys = new OrganizationApiKeys(testDatabaseRuntime(database), testDatabaseLocks(database));
  }, 120_000);

  afterAll(async () => {
    await holder.close();
    await database.close();
    await postgres.stop();
  }, 120_000);

  async function keyWithToken() {
    const created = await keys.create({
      organizationId: "org",
      createdByUserId: "creator",
      name: `enroller-${randomUUID()}`,
      scopes: ["daemons:enroll"],
    });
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
    return { keyId: created.summary.id, verifier };
  }

  function redeem(verifier: string, { now = new Date(), idempotencyKey = randomUUID() } = {}) {
    return database.enrollDaemon({
      daemonId: randomUUID(),
      idempotencyKey,
      tokenVerifier: verifier,
      serverId: randomUUID(),
      daemonPublicKey: "public-key",
      credentialVerifier: "credential-verifier",
      permissions: ["hub.execute"],
      now,
    });
  }

  function enrolledId(result: Awaited<ReturnType<typeof redeem>>): string {
    if (result === undefined || result.status === "slug_conflict") {
      throw new Error("expected an enrolled daemon");
    }
    return result.id;
  }

  async function settlesWithin<T>(work: Promise<T>, ms: number): Promise<boolean> {
    const timeout = new Promise<false>((resolve) => setTimeout(() => resolve(false), ms));
    return Promise.race([work.then(() => true as const), timeout]);
  }

  it("waits for a revocation that holds the key lock and then refuses the token", async () => {
    const { verifier } = await keyWithToken();
    const capturedClock = new Date();
    let redemption: ReturnType<typeof redeem> | undefined;
    await holder.transaction(async (transaction) => {
      await keys.revokeForCreator("org", "creator", transaction);
      redemption = redeem(verifier, { now: capturedClock });
      assert.equal(await settlesWithin(redemption, WAIT_MS), false);
    });
    assert.equal(await redemption, undefined);
  });

  it("redeems the token when the key is still live once the lock frees", async () => {
    const { keyId, verifier } = await keyWithToken();
    let redemption: ReturnType<typeof redeem> | undefined;
    await holder.transaction(async (transaction) => {
      await testDatabaseLocks(database).withTxLock(transaction, keyId);
      redemption = redeem(verifier);
      assert.equal(await settlesWithin(redemption, WAIT_MS), false);
    });
    enrolledId(await redemption);

    await holder.transaction((transaction) => keys.revokeForCreator("org", "creator", transaction));
    assert.equal(await redeem(verifier), undefined);
  });

  it("returns the daemon a token already enrolled when the same request repeats after revocation", async () => {
    const { keyId, verifier } = await keyWithToken();
    const idempotencyKey = randomUUID();
    const firstId = enrolledId(await redeem(verifier, { idempotencyKey }));
    assert.equal(await keys.revoke("org", keyId), true);

    const input = {
      daemonId: firstId,
      idempotencyKey,
      tokenVerifier: verifier,
      serverId: randomUUID(),
      daemonPublicKey: "public-key",
      credentialVerifier: "credential-verifier",
      permissions: ["hub.execute"],
      now: new Date(),
    };
    const repeated = await database.enrollDaemon(input);
    assert.equal(enrolledId(repeated), firstId);
    assert.equal(await redeem(verifier), undefined);
  });
});
