import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterEach, describe, it } from "vitest";
import { testPostgresContainer } from "../test-utils/postgres-container.js";
import {
  embeddedDatabaseRuntime,
  postgresDatabaseRuntime,
  type DatabaseRuntimeBundle,
} from "./runtime/index.js";

const MIGRATION = "0076_api_key_creator_access";
const migrations = readMigrationFiles({ migrationsFolder: join(process.cwd(), "drizzle") });
const beforeMigration = migrations.slice(0, migrationIndex());
const roots: string[] = [];
const REVOKED_EARLIER = "2026-01-02T03:04:05.000Z";
const EMPTY_SALT = `${"A".repeat(42)}A`;

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function migrationIndex(): number {
  const index = migrations.findIndex(({ sql }) => sql.join("").includes('"revoked_reason"'));
  if (index < 0) throw new Error(`${MIGRATION} is missing`);
  return index;
}

describe("API key creator access migration", () => {
  it.each(["PGlite", "PostgreSQL"] as const)(
    "revokes live keys whose creator no longer manages the organization in %s",
    async (engine) => {
      const fixture = await databaseBeforeMigration(engine);
      try {
        const ids = await seed(fixture.bundle);
        await fixture.bundle.runtime.migrate();

        assert.deepEqual(await keyStates(fixture.bundle), {
          "owner key": { revoked: false, reason: null },
          "admin key": { revoked: false, reason: null },
          "demoted key": { revoked: true, reason: "creator_lost_manager_access" },
          "removed key": { revoked: true, reason: "creator_lost_manager_access" },
          "other organization key": { revoked: true, reason: "creator_lost_manager_access" },
          "demoted signing key": { revoked: true, reason: "creator_lost_manager_access" },
          "orphan key": { revoked: false, reason: null },
          "revoked earlier": { revoked: true, reason: null },
          "expired key": { revoked: false, reason: null },
        });
        assert.equal(await revokedAt(fixture.bundle, "revoked earlier"), REVOKED_EARLIER);
        assert.deepEqual(await liveTokens(fixture.bundle), {
          [ids.ownerToken]: true,
          [ids.demotedToken]: false,
        });
        assert.equal(await secretCount(fixture.bundle, ids.signingKey), 0);
        assert.equal(await secretCount(fixture.bundle, ids.ownerSigningKey), 1);
      } finally {
        await fixture.close();
      }
    },
    120_000,
  );
});

async function seed(bundle: DatabaseRuntimeBundle) {
  const query = (text: string, values: unknown[] = []) => bundle.runtime.query(text, values);
  await query(`insert into organization (id, name, slug) values
    ('org-a', 'A', 'org-a'), ('org-b', 'B', 'org-b')`);
  await query(`insert into "user" (id, name, email, email_verified) values
    ('u-owner', 'Owner', 'owner@example.test', true),
    ('u-admin', 'Admin', 'admin@example.test', true),
    ('u-demoted', 'Demoted', 'demoted@example.test', true),
    ('u-removed', 'Removed', 'removed@example.test', true),
    ('u-elsewhere', 'Elsewhere', 'elsewhere@example.test', true)`);
  await query(`insert into member (id, organization_id, user_id, role) values
    ('m-owner', 'org-a', 'u-owner', 'owner'),
    ('m-admin', 'org-a', 'u-admin', 'admin'),
    ('m-demoted', 'org-a', 'u-demoted', 'member'),
    ('m-elsewhere', 'org-b', 'u-elsewhere', 'owner')`);
  const keys: [string, string | null, string | null][] = [
    ["owner key", "u-owner", null],
    ["admin key", "u-admin", null],
    ["demoted key", "u-demoted", null],
    ["removed key", "u-removed", null],
    ["other organization key", "u-elsewhere", null],
    ["orphan key", null, null],
    ["revoked earlier", "u-demoted", REVOKED_EARLIER],
  ];
  const ids = new Map<string, string>();
  for (const [name, creator, revoked] of keys) {
    ids.set(name, await insertKey(bundle, { name, creator, revokedAt: revoked }));
  }
  await insertKey(bundle, {
    name: "expired key",
    creator: "u-demoted",
    revokedAt: null,
    expiresAt: "2026-01-01T00:00:00.000Z",
  });
  const signingKey = await insertSigningKey(bundle, "demoted signing key", "u-demoted");
  const ownerSigningKey = await insertSigningKey(bundle, "owner signing key", "u-owner");
  const ownerToken = await insertToken(bundle, requireId(ids, "owner key"));
  const demotedToken = await insertToken(bundle, requireId(ids, "demoted key"));
  return { signingKey, ownerSigningKey, ownerToken, demotedToken };
}

function requireId(ids: Map<string, string>, name: string): string {
  const id = ids.get(name);
  if (id === undefined) throw new Error(`missing key ${name}`);
  return id;
}

async function insertKey(
  bundle: DatabaseRuntimeBundle,
  key: { name: string; creator: string | null; revokedAt: string | null; expiresAt?: string },
): Promise<string> {
  const id = randomUUID();
  await bundle.runtime.query(
    `insert into organization_api_keys
       (id, organization_id, name, prefix, verifier, scopes, created_by_user_id, revoked_at,
        expires_at)
     values ($1, 'org-a', $2, $3, 'verifier', ARRAY['runs:dispatch'], $4, $5, $6)`,
    [id, key.name, `prefix-${id}`, key.creator, key.revokedAt, key.expiresAt ?? null],
  );
  return id;
}

async function insertSigningKey(
  bundle: DatabaseRuntimeBundle,
  name: string,
  creator: string,
): Promise<string> {
  const id = randomUUID();
  await bundle.runtime.query(
    `insert into organization_api_keys
       (id, organization_id, name, prefix, verifier, scopes, created_by_user_id, actor,
        allowed_triggers, webhook_auth_mode, webhook_signature_profile, webhook_target_trigger_id)
     values ($1, 'org-a', $2, $3, 'verifier', ARRAY['events:send'], $4, 'ci',
             ARRAY['deploy'], 'hmac', 'github_sha256', $5)`,
    [id, name, `prefix-${id}`, creator, randomUUID()],
  );
  await bundle.runtime.query(
    `insert into organization_webhook_secrets
       (organization_id, api_key_id, slot, version_id, master_key_id, salt)
     values ('org-a', $1, 'current', $2, 'master', $3)`,
    [id, randomUUID(), EMPTY_SALT],
  );
  return id;
}

async function insertToken(bundle: DatabaseRuntimeBundle, apiKeyId: string): Promise<string> {
  const id = randomUUID();
  await bundle.runtime.query(
    `insert into daemon_enrollment_tokens
       (id, verifier, organization_id, issued_by_api_key_id, expires_at)
     values ($1, $2, 'org-a', $3, now() + interval '1 hour')`,
    [id, `verifier-${id}`, apiKeyId],
  );
  return id;
}

async function keyStates(bundle: DatabaseRuntimeBundle) {
  const result = await bundle.runtime.query<{
    name: string;
    revoked: boolean;
    revoked_reason: string | null;
  }>(
    `select name, revoked_at is not null as revoked, revoked_reason from organization_api_keys
     where name <> 'owner signing key'`,
  );
  return Object.fromEntries(
    result.rows.map(({ name, revoked, revoked_reason }) => [
      name,
      { revoked, reason: revoked_reason },
    ]),
  );
}

async function revokedAt(bundle: DatabaseRuntimeBundle, name: string): Promise<string> {
  const result = await bundle.runtime.query<{ revoked_at: Date }>(
    "select revoked_at from organization_api_keys where name = $1",
    [name],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error(`missing key ${name}`);
  return row.revoked_at.toISOString();
}

async function liveTokens(bundle: DatabaseRuntimeBundle): Promise<Record<string, boolean>> {
  const result = await bundle.runtime.query<{ id: string; live: boolean }>(
    "select id, expires_at > now() and consumed_at is null as live from daemon_enrollment_tokens",
  );
  return Object.fromEntries(result.rows.map(({ id, live }) => [id, live]));
}

async function secretCount(bundle: DatabaseRuntimeBundle, apiKeyId: string): Promise<number> {
  const result = await bundle.runtime.query<{ count: number }>(
    "select count(*)::integer as count from organization_webhook_secrets where api_key_id = $1",
    [apiKeyId],
  );
  return result.rows[0]?.count ?? 0;
}

async function databaseBeforeMigration(engine: "PGlite" | "PostgreSQL"): Promise<{
  bundle: DatabaseRuntimeBundle;
  close(): Promise<void>;
}> {
  if (engine === "PGlite") {
    const root = await mkdtemp(join(tmpdir(), "hub-api-key-creator-"));
    roots.push(root);
    const client = new PGlite(root);
    await client.waitReady;
    try {
      await client.exec(journalSql());
      await client.transaction(async (transaction) => {
        for (const migration of beforeMigration) {
          for (const statement of migration.sql) await transaction.exec(statement);
          await transaction.query(
            "insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)",
            [migration.hash, migration.folderMillis],
          );
        }
      });
    } finally {
      await client.close();
    }
    const bundle = await embeddedDatabaseRuntime(root);
    return { bundle, close: () => bundle.runtime.close() };
  }
  const postgres = await testPostgresContainer().start();
  const bundle = await postgresDatabaseRuntime(postgres.getConnectionUri());
  await bundle.runtime.query(journalSql());
  await bundle.runtime.transaction(async (transaction) => {
    for (const migration of beforeMigration) {
      for (const statement of migration.sql) await transaction.query(statement);
      await transaction.query(
        "insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)",
        [migration.hash, migration.folderMillis],
      );
    }
  });
  return {
    bundle,
    close: async () => {
      await bundle.runtime.close();
      await postgres.stop();
    },
  };
}

function journalSql(): string {
  return `create schema if not exists drizzle;
    create table drizzle.__drizzle_migrations (
      id serial primary key,
      hash text not null,
      created_at bigint
    );`;
}
