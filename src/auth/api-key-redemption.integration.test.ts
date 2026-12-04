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

const LOCK_WAIT_LIMIT_MS = 10_000;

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

  type HolderTransaction = Parameters<Parameters<typeof holder.transaction>[0]>[0];

  async function backendPid(transaction: HolderTransaction): Promise<number> {
    const result = await transaction.query<{ pid: number }>(`select pg_backend_pid() as pid`);
    const row = result.rows[0];
    assert.ok(row !== undefined);
    return row.pid;
  }

  /** True once another backend is blocked on an advisory lock the holder backend owns. */
  async function waiterBlockedOnHolder(holderPid: number): Promise<boolean> {
    const result = await holder.query(
      `select 1
         from pg_locks waiting
         join pg_locks owned
           on owned.locktype = 'advisory' and owned.granted
          and owned.classid = waiting.classid and owned.objid = waiting.objid
          and owned.objsubid = waiting.objsubid
        where waiting.locktype = 'advisory' and not waiting.granted
          and owned.pid = $1 and waiting.pid <> $1`,
      [holderPid],
    );
    return result.rows.length > 0;
  }

  async function expectBlockedOnAdvisoryLock<T>(
    holderPid: number,
    redemption: Promise<T>,
  ): Promise<void> {
    let settled = false;
    void redemption.then(
      () => (settled = true),
      () => (settled = true),
    );
    const deadline = Date.now() + LOCK_WAIT_LIMIT_MS;
    while (!(await waiterBlockedOnHolder(holderPid))) {
      assert.ok(Date.now() < deadline, "redemption never waited on the holder's advisory lock");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(settled, false);
  }

  /**
   * Leaves the token expiring at the revocation's own timestamp, the value an expiry capped at
   * the revocation time gives. A redemption clock captured earlier still sees it as live, so only
   * the issuer's revoked state can refuse it.
   */
  async function expireAtRevocation(
    transaction: HolderTransaction,
    verifier: string,
    capturedClock: Date,
  ): Promise<void> {
    await transaction.query(
      `update daemon_enrollment_tokens set expires_at = now() where verifier = $1`,
      [verifier],
    );
    const live = await transaction.query<{ later: boolean }>(
      `select expires_at > $2::timestamptz as later from daemon_enrollment_tokens
       where verifier = $1`,
      [verifier, capturedClock],
    );
    assert.equal(live.rows[0]?.later, true);
  }

  it("waits for a revocation that holds the key lock and then refuses the token", async () => {
    const { verifier } = await keyWithToken();
    const captured = await holder.query<{ at: Date }>(`select clock_timestamp() as at`);
    const capturedClock = captured.rows[0]?.at;
    assert.ok(capturedClock instanceof Date);
    await holder.query(`select pg_sleep(0.01)`);
    let redemption: ReturnType<typeof redeem> | undefined;
    await holder.transaction(async (transaction) => {
      const started = await transaction.query<{ later: boolean }>(
        `select now() > $1::timestamptz as later`,
        [capturedClock],
      );
      assert.equal(started.rows[0]?.later, true);
      await keys.revokeForCreator("org", "creator", transaction);
      await expireAtRevocation(transaction, verifier, capturedClock);
      redemption = redeem(verifier, { now: capturedClock });
      await expectBlockedOnAdvisoryLock(await backendPid(transaction), redemption);
    });
    assert.equal(await redemption, undefined);
  });

  it("redeems the token when the key is still live once the lock frees", async () => {
    const { keyId, verifier } = await keyWithToken();
    let redemption: ReturnType<typeof redeem> | undefined;
    await holder.transaction(async (transaction) => {
      await testDatabaseLocks(database).withTxLock(transaction, keyId);
      redemption = redeem(verifier);
      await expectBlockedOnAdvisoryLock(await backendPid(transaction), redemption);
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
