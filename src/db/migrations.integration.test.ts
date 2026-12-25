import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";

import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { testPostgresContainer } from "../test-utils/postgres-container.js";
import {
  postgresDatabaseRuntime,
  type DatabaseRuntime,
  type QueryHandle,
  type QueryRow,
} from "./runtime/index.js";
import { createPostgresQueryRuntime, createDatabase } from "./test-utils/runtime.js";
import { z } from "zod";
import { dump } from "js-yaml";
import { createHubApplication } from "../app.js";
import { ProjectConfigurationStore, revisionBundleFiles } from "../configuration/store.js";
import { configurationBundleFixture } from "../test-utils/configuration-bundle.js";
import { InstanceSetup } from "../instance-setup/index.js";
import { UNLIMITED_PROVISIONING } from "../organizations/provisioning.js";
import type { InstanceAuthPolicy } from "../auth/instance-policy.js";
import { OrganizationApiKeys } from "../auth/api-keys.js";
import { readSignatureClaim, readWebhookSigningSettings } from "../auth/webhook-signatures.js";
import { API_KEY_SCOPES, type ApiKeyScope } from "../auth/api-key-contract.js";
import type { OperationAuthenticator } from "../auth/operation-auth.js";
import { EntitlementsService } from "../entitlements/service.js";
import { migrateLegacyProjectTriggers } from "../triggers/migration.js";
import type { MigrateProjectTriggersInput } from "./types.js";

const GITHUB_OWNER = { providerApplicationId: "42", configurationVersion: 0 };

const LEGACY_MIGRATIONS = join(process.cwd(), "src/db/migrations");
const DRIZZLE_MIGRATIONS = join(process.cwd(), "drizzle");
const TRIGGER_NAME_ORDER_MIGRATION = "0064_organization_trigger_name_order";
const DROPPED_EVENT_ACTIVITY_MIGRATION = "0066_dropped_event_activity";
const ACTIVITY_WEBHOOK_LOOKUP_MIGRATION = "0065_activity_webhook_receipt_lookup";
const LINEAR_RUN_REPLIES_MIGRATION = "0067_linear_run_replies";
const SURFACE_PERSISTENCE_MIGRATION = "0068_surface_persistence";
const ACCOUNT_ATTENTION_STATE_MIGRATION = "0069_account_attention_state";
const TRIGGER_WEBHOOK_KEY_EXPIRY_MIGRATION = "0070_trigger_webhook_key_expiry";
const DAEMON_VERSION_MIGRATION = "0071_daemon_version";
const TERMINAL_NOTIFICATION_RETRIES_MIGRATION = "0072_terminal_notification_retries";
const WORKFLOW_WORKER_LOAD_MIGRATION = "0073_workflow_worker_load";
const DAEMON_CONNECTION_ID_MIGRATION = "0074_daemon_connection_id";
const DAEMON_LAST_CLOSE_MIGRATION = "0075_daemon_last_close";
const API_KEY_CREATOR_ACCESS_MIGRATION = "0076_api_key_creator_access";
const TRIGGER_DELETION_MIGRATION = "0077_melodic_mulholland_black";
const ALERTS_MIGRATION = "0078_alerts";
const STORED_KEYS_MIGRATION = "0079_stored_keys";
const AGENT_USAGE_MIGRATION = "0080_agent_usage";
const CONCURRENCY_MIGRATION = "0081_rare_stranger";
const SIGNED_WEBHOOKS_MIGRATION = "0082_signed_webhooks";
const TRIGGER_LIMITS_MIGRATION = "0083_ambitious_pride";
const HELD_REPLIES_MIGRATION = "0084_held_replies";
const DAEMON_AGENT_LIMIT_MIGRATION = "0085_daemon_agent_limit";
const REPEAT_MIGRATION = "0086_dusty_eddie_brock";
const DAILY_SUMMARY_MIGRATION = "0087_nosy_black_panther";
const ENTITLEMENT_SEQUENCE_MIGRATION = "0088_abandoned_stark_industries";
const SCRIPT_TOKEN_LEASE_MIGRATION = "0089_colorful_morph";
const RUN_WORKSPACE_MIGRATION = "0090_same_grim_reaper";
async function journalEntry(index: number, tag: string) {
  const entry = (await readMigrationJournal()).entries[index];
  assert.ok(entry);
  assert.equal(entry.tag, tag);
  return entry;
}

const LINEAR_RUN_REPLIES_WHEN = 1795305193694;
const migrationJournalSchema = z.object({
  entries: z.array(
    z.object({
      idx: z.number().int(),
      tag: z.string(),
      when: z.number(),
    }),
  ),
});

it("places surface persistence at journal index 68 after the accepted reply migration", async () => {
  const { entries } = await readMigrationJournal();
  const reply = entries[67];
  const surface = entries[68];
  assert.deepEqual(reply, {
    idx: 67,
    tag: LINEAR_RUN_REPLIES_MIGRATION,
    when: LINEAR_RUN_REPLIES_WHEN,
  });
  assert.ok(surface);
  assert.equal(surface.idx, 68);
  assert.equal(surface.tag, SURFACE_PERSISTENCE_MIGRATION);
  for (const [index, entry] of entries.entries()) {
    const previous = entries[index - 1];
    if (previous !== undefined) {
      assert.ok(entry.when > previous.when, `${entry.tag} must follow ${previous.tag} in time`);
    }
  }
});

it("chains the surface persistence snapshot to the accepted reply snapshot", async () => {
  const snapshotSchema = z.object({ id: z.uuid(), prevId: z.uuid() });
  const reply = snapshotSchema.parse(
    JSON.parse(await readFile(join(DRIZZLE_MIGRATIONS, "meta/0067_snapshot.json"), "utf8")),
  );
  const surface = snapshotSchema.parse(
    JSON.parse(await readFile(join(DRIZZLE_MIGRATIONS, "meta/0068_snapshot.json"), "utf8")),
  );
  assert.equal(surface.prevId, reply.id);
});

describe("database migration application", () => {
  let postgres: StartedPostgreSqlContainer;

  beforeAll(async () => {
    postgres = await testPostgresContainer().start();
  }, 120_000);

  afterAll(async () => {
    await postgres.stop();
  }, 120_000);

  it("upgrades populated build 20 trigger rows through the dropped-event and reply migrations exactly once", async () => {
    const build20Tag = "0063_interactive_sessions";
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "trigger_order_upgrade",
      through: build20Tag,
    });
    const { runtime } = await postgresDatabaseRuntime(url);
    try {
      const journal = () =>
        runtime.query<{ hash: string }>(
          "select hash from drizzle.__drizzle_migrations order by id",
        );
      const triggers = () =>
        runtime.query("select id, name, active_revision_id from organization_triggers order by id");
      const index = (name: string) =>
        runtime.query<{ indexdef: string }>(
          "select indexdef from pg_indexes where schemaname = 'public' and indexname = $1",
          [name],
        );
      const triggerIndex = "organization_triggers_organization_name_c_id_idx";
      const droppedIndex = "provider_event_receipts_org_dropped_order_idx";
      const webhookIndex = "provider_event_receipts_org_webhook_idx";
      const { entries } = await readMigrationJournal();
      assert.deepEqual(
        entries.slice(64).map(({ idx, tag }) => [idx, tag]),
        [
          [64, TRIGGER_NAME_ORDER_MIGRATION],
          [65, ACTIVITY_WEBHOOK_LOOKUP_MIGRATION],
          [66, DROPPED_EVENT_ACTIVITY_MIGRATION],
          [67, LINEAR_RUN_REPLIES_MIGRATION],
          [68, SURFACE_PERSISTENCE_MIGRATION],
          [69, ACCOUNT_ATTENTION_STATE_MIGRATION],
          [70, TRIGGER_WEBHOOK_KEY_EXPIRY_MIGRATION],
          [71, DAEMON_VERSION_MIGRATION],
          [72, TERMINAL_NOTIFICATION_RETRIES_MIGRATION],
          [73, WORKFLOW_WORKER_LOAD_MIGRATION],
          [74, DAEMON_CONNECTION_ID_MIGRATION],
          [75, DAEMON_LAST_CLOSE_MIGRATION],
          [76, API_KEY_CREATOR_ACCESS_MIGRATION],
          [77, TRIGGER_DELETION_MIGRATION],
          [78, ALERTS_MIGRATION],
          [79, STORED_KEYS_MIGRATION],
          [80, AGENT_USAGE_MIGRATION],
          [81, CONCURRENCY_MIGRATION],
          [82, SIGNED_WEBHOOKS_MIGRATION],
          [83, TRIGGER_LIMITS_MIGRATION],
          [84, HELD_REPLIES_MIGRATION],
          [85, DAEMON_AGENT_LIMIT_MIGRATION],
          [86, REPEAT_MIGRATION],
          [87, DAILY_SUMMARY_MIGRATION],
          [88, ENTITLEMENT_SEQUENCE_MIGRATION],
          [89, SCRIPT_TOKEN_LEASE_MIGRATION],
          [90, RUN_WORKSPACE_MIGRATION],
        ],
      );
      const baseline = (await journal()).rows;
      assert.equal(baseline.length, 64);
      assert.equal(
        baseline.at(-1)?.hash,
        createHash("sha256")
          .update(await readFile(join(DRIZZLE_MIGRATIONS, `${build20Tag}.sql`)))
          .digest("hex"),
      );
      assert.equal((await index(triggerIndex)).rowCount, 0);
      assert.equal((await index(webhookIndex)).rowCount, 0);
      assert.equal((await index(droppedIndex)).rowCount, 0);
      await runtime.query(`
        insert into organization (id, name, slug) values ('trigger-order', 'Trigger order', 'trigger-order');
        insert into organization_triggers (organization_id, name, format)
          values ('trigger-order', 'a_z', 'single_run'), ('trigger-order', 'a-z', 'single_run'),
                 ('trigger-order', 'inactive', 'single_run');
        with revisions as (
          insert into organization_trigger_revisions
            (trigger_id, organization_id, version, yaml, normalized_configuration, content_hash, source_kind, source_evidence)
          select id, organization_id, 1, '', '{}', name, 'manual', '{}' from organization_triggers
            where organization_id = 'trigger-order' and name <> 'inactive'
          returning id, trigger_id
        )
        update organization_triggers t set active_revision_id = r.id from revisions r where t.id = r.trigger_id;
      `);
      const before = (await triggers()).rows;
      assert.equal(before.length, 3);
      await runtime.migrate();
      assert.deepEqual((await triggers()).rows, before);
      const migrated = (await journal()).rows;
      const nameOrderMigration = await readFile(
        join(DRIZZLE_MIGRATIONS, `${TRIGGER_NAME_ORDER_MIGRATION}.sql`),
      );
      const webhookLookupMigration = await readFile(
        join(DRIZZLE_MIGRATIONS, `${ACTIVITY_WEBHOOK_LOOKUP_MIGRATION}.sql`),
      );
      const droppedEventActivityMigration = await readFile(
        join(DRIZZLE_MIGRATIONS, `${DROPPED_EVENT_ACTIVITY_MIGRATION}.sql`),
      );
      const replyMigration = await readFile(
        join(DRIZZLE_MIGRATIONS, `${LINEAR_RUN_REPLIES_MIGRATION}.sql`),
      );
      assert.deepEqual(migrated, [
        ...baseline,
        { hash: createHash("sha256").update(nameOrderMigration).digest("hex") },
        { hash: createHash("sha256").update(webhookLookupMigration).digest("hex") },
        { hash: createHash("sha256").update(droppedEventActivityMigration).digest("hex") },
        { hash: createHash("sha256").update(replyMigration).digest("hex") },
        { hash: await migrationHash(SURFACE_PERSISTENCE_MIGRATION) },
        { hash: await migrationHash(ACCOUNT_ATTENTION_STATE_MIGRATION) },
        { hash: await migrationHash(TRIGGER_WEBHOOK_KEY_EXPIRY_MIGRATION) },
        { hash: await migrationHash(DAEMON_VERSION_MIGRATION) },
        { hash: await migrationHash(TERMINAL_NOTIFICATION_RETRIES_MIGRATION) },
        { hash: await migrationHash(WORKFLOW_WORKER_LOAD_MIGRATION) },
        { hash: await migrationHash(DAEMON_CONNECTION_ID_MIGRATION) },
        { hash: await migrationHash(DAEMON_LAST_CLOSE_MIGRATION) },
        { hash: await migrationHash(API_KEY_CREATOR_ACCESS_MIGRATION) },
        { hash: await migrationHash(TRIGGER_DELETION_MIGRATION) },
        { hash: await migrationHash(ALERTS_MIGRATION) },
        { hash: await migrationHash(STORED_KEYS_MIGRATION) },
        { hash: await migrationHash(AGENT_USAGE_MIGRATION) },
        { hash: await migrationHash(CONCURRENCY_MIGRATION) },
        { hash: await migrationHash(SIGNED_WEBHOOKS_MIGRATION) },
        { hash: await migrationHash(TRIGGER_LIMITS_MIGRATION) },
        { hash: await migrationHash(HELD_REPLIES_MIGRATION) },
        { hash: await migrationHash(DAEMON_AGENT_LIMIT_MIGRATION) },
        { hash: await migrationHash(REPEAT_MIGRATION) },
        { hash: await migrationHash(DAILY_SUMMARY_MIGRATION) },
        { hash: await migrationHash(ENTITLEMENT_SEQUENCE_MIGRATION) },
        { hash: await migrationHash(SCRIPT_TOKEN_LEASE_MIGRATION) },
        { hash: await migrationHash(RUN_WORKSPACE_MIGRATION) },
      ]);
      const [definition] = (await index(triggerIndex)).rows;
      assert.ok(definition);
      assert.match(
        definition.indexdef,
        /\(organization_id, name COLLATE "C", id\).*active_revision_id IS NOT NULL/u,
      );
      const [webhookDefinition] = (await index(webhookIndex)).rows;
      assert.ok(webhookDefinition);
      assert.match(
        webhookDefinition.indexdef,
        /\(organization_id, id\).*provider = 'manual'.*source = 'webhook.received'/u,
      );
      const [droppedDefinition] = (await index(droppedIndex)).rows;
      assert.ok(droppedDefinition);
      assert.match(
        droppedDefinition.indexdef,
        /\(organization_id, received_at DESC, id DESC, provider, dropped_reason\).*dropped_reason IS NOT NULL/u,
      );
      await runtime.migrate();
      assert.deepEqual((await journal()).rows, migrated);
    } finally {
      await runtime.close();
    }
  }, 120_000);

  it("upgrades preexisting session rows from 0067 and supports legacy profile and session writes", async () => {
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "surface_persistence_upgrade",
      through: LINEAR_RUN_REPLIES_MIGRATION,
    });
    const { runtime } = await postgresDatabaseRuntime(url);
    const machineId = randomUUID();
    const daemonId = randomUUID();
    const profileId = randomUUID();
    const sessionId = randomUUID();
    const organizationId = "old-session-org";
    const journal = () =>
      runtime.query<{ hash: string; created_at: string }>(
        "select hash, created_at::text from drizzle.__drizzle_migrations order by id",
      );
    const insertProfile = (id: string, name: string) =>
      runtime.query(
        `insert into interactive_session_profiles
          (id, organization_id, daemon_id, name, cwd, provider, status)
         values ($1, $2, $3, $4, '/repo', 'codex', 'active')`,
        [id, organizationId, daemonId, name],
      );
    const insertSession = (id: string, profile: string) =>
      runtime.query(
        `insert into interactive_sessions
          (id, organization_id, daemon_id, profile_id, profile_version, launch, title, state,
           start_idempotency_key, start_request_hash)
         values ($1, $2, $3, $4, 1, '{}', 'Legacy session', 'starting', $5, 'old-hash')`,
        [id, organizationId, daemonId, profile, randomUUID()],
      );
    try {
      await runtime.query("insert into organization (id, name, slug) values ($1, $1, $1)", [
        organizationId,
      ]);
      await runtime.query(
        "insert into machines (id, org_id, source, status) values ($1, $2, '{}', 'alive')",
        [machineId, organizationId],
      );
      await runtime.query(
        `insert into daemons
           (id, idempotency_key, enrollment_verifier, slug, machine_id, organization_id, server_id,
            daemon_public_key, credential_verifier, scopes, status)
         values ($1, 'test-idempotency', 'test-enrollment', 'test-daemon', $2, $3, 'test-server', 'test-key',
                 'test-verifier', '["hub.execution.*"]', 'active')`,
        [daemonId, machineId, organizationId],
      );
      await insertProfile(profileId, "Old profile");
      await insertSession(sessionId, profileId);
      const baseline = (await journal()).rows;
      assert.equal(baseline.length, 68);
      assert.deepEqual(baseline.at(-1), {
        hash: await migrationHash(LINEAR_RUN_REPLIES_MIGRATION),
        created_at: String(LINEAR_RUN_REPLIES_WHEN),
      });
      const surface = (await readMigrationJournal()).entries[68];
      assert.equal(surface?.tag, SURFACE_PERSISTENCE_MIGRATION);
      const attention = (await readMigrationJournal()).entries[69];
      assert.equal(attention?.tag, ACCOUNT_ATTENTION_STATE_MIGRATION);
      const keyExpiry = (await readMigrationJournal()).entries[70];
      assert.equal(keyExpiry?.tag, TRIGGER_WEBHOOK_KEY_EXPIRY_MIGRATION);
      const daemonVersion = (await readMigrationJournal()).entries[71];
      assert.equal(daemonVersion?.tag, DAEMON_VERSION_MIGRATION);
      const terminalRetries = (await readMigrationJournal()).entries[72];
      assert.equal(terminalRetries?.tag, TERMINAL_NOTIFICATION_RETRIES_MIGRATION);
      const workerLoad = (await readMigrationJournal()).entries[73];
      assert.equal(workerLoad?.tag, WORKFLOW_WORKER_LOAD_MIGRATION);
      const daemonConnectionId = (await readMigrationJournal()).entries[74];
      assert.equal(daemonConnectionId?.tag, DAEMON_CONNECTION_ID_MIGRATION);
      const daemonLastClose = (await readMigrationJournal()).entries[75];
      assert.equal(daemonLastClose?.tag, DAEMON_LAST_CLOSE_MIGRATION);
      const apiKeyCreatorAccess = (await readMigrationJournal()).entries[76];
      assert.equal(apiKeyCreatorAccess?.tag, API_KEY_CREATOR_ACCESS_MIGRATION);
      const triggerDeletion = await journalEntry(77, TRIGGER_DELETION_MIGRATION);
      const alerts = await journalEntry(78, ALERTS_MIGRATION);
      const storedKeys = await journalEntry(79, STORED_KEYS_MIGRATION);
      const agentUsage = await journalEntry(80, AGENT_USAGE_MIGRATION);
      const concurrency = await journalEntry(81, CONCURRENCY_MIGRATION);
      const signedWebhooks = await journalEntry(82, SIGNED_WEBHOOKS_MIGRATION);
      const triggerLimits = await journalEntry(83, TRIGGER_LIMITS_MIGRATION);
      const heldReplies = await journalEntry(84, HELD_REPLIES_MIGRATION);
      const agentLimit = await journalEntry(85, DAEMON_AGENT_LIMIT_MIGRATION);
      const repeat = await journalEntry(86, REPEAT_MIGRATION);
      const dailySummary = await journalEntry(87, DAILY_SUMMARY_MIGRATION);
      const entitlementSequence = await journalEntry(88, ENTITLEMENT_SEQUENCE_MIGRATION);
      const scriptTokenLease = await journalEntry(89, SCRIPT_TOKEN_LEASE_MIGRATION);
      const runWorkspace = await journalEntry(90, RUN_WORKSPACE_MIGRATION);
      const upgraded = [
        ...baseline,
        {
          hash: await migrationHash(SURFACE_PERSISTENCE_MIGRATION),
          created_at: String(surface.when),
        },
        {
          hash: await migrationHash(ACCOUNT_ATTENTION_STATE_MIGRATION),
          created_at: String(attention.when),
        },
        {
          hash: await migrationHash(TRIGGER_WEBHOOK_KEY_EXPIRY_MIGRATION),
          created_at: String(keyExpiry.when),
        },
        {
          hash: await migrationHash(DAEMON_VERSION_MIGRATION),
          created_at: String(daemonVersion.when),
        },
        {
          hash: await migrationHash(TERMINAL_NOTIFICATION_RETRIES_MIGRATION),
          created_at: String(terminalRetries.when),
        },
        {
          hash: await migrationHash(WORKFLOW_WORKER_LOAD_MIGRATION),
          created_at: String(workerLoad.when),
        },
        {
          hash: await migrationHash(DAEMON_CONNECTION_ID_MIGRATION),
          created_at: String(daemonConnectionId.when),
        },
        {
          hash: await migrationHash(DAEMON_LAST_CLOSE_MIGRATION),
          created_at: String(daemonLastClose.when),
        },
        {
          hash: await migrationHash(API_KEY_CREATOR_ACCESS_MIGRATION),
          created_at: String(apiKeyCreatorAccess.when),
        },
        {
          hash: await migrationHash(TRIGGER_DELETION_MIGRATION),
          created_at: String(triggerDeletion.when),
        },
        {
          hash: await migrationHash(ALERTS_MIGRATION),
          created_at: String(alerts.when),
        },
        {
          hash: await migrationHash(STORED_KEYS_MIGRATION),
          created_at: String(storedKeys.when),
        },
        {
          hash: await migrationHash(AGENT_USAGE_MIGRATION),
          created_at: String(agentUsage.when),
        },
        {
          hash: await migrationHash(CONCURRENCY_MIGRATION),
          created_at: String(concurrency.when),
        },
        {
          hash: await migrationHash(SIGNED_WEBHOOKS_MIGRATION),
          created_at: String(signedWebhooks.when),
        },
        {
          hash: await migrationHash(TRIGGER_LIMITS_MIGRATION),
          created_at: String(triggerLimits.when),
        },
        {
          hash: await migrationHash(HELD_REPLIES_MIGRATION),
          created_at: String(heldReplies.when),
        },
        {
          hash: await migrationHash(DAEMON_AGENT_LIMIT_MIGRATION),
          created_at: String(agentLimit.when),
        },
        {
          hash: await migrationHash(REPEAT_MIGRATION),
          created_at: String(repeat.when),
        },
        {
          hash: await migrationHash(DAILY_SUMMARY_MIGRATION),
          created_at: String(dailySummary.when),
        },
        {
          hash: await migrationHash(ENTITLEMENT_SEQUENCE_MIGRATION),
          created_at: String(entitlementSequence.when),
        },
        {
          hash: await migrationHash(SCRIPT_TOKEN_LEASE_MIGRATION),
          created_at: String(scriptTokenLease.when),
        },
        {
          hash: await migrationHash(RUN_WORKSPACE_MIGRATION),
          created_at: String(runWorkspace.when),
        },
      ];
      await runtime.migrate();
      assert.deepEqual((await journal()).rows, upgraded);
      await runtime.migrate();
      assert.deepEqual((await journal()).rows, upgraded);

      const legacyWriterProfileId = randomUUID();
      const legacyWriterSessionId = randomUUID();
      await insertProfile(legacyWriterProfileId, "Older code profile");
      await insertSession(legacyWriterSessionId, legacyWriterProfileId);
      await runtime.query(
        "update interactive_session_profiles set name = 'Updated profile' where id = $1",
        [profileId],
      );
      assert.deepEqual(
        (
          await runtime.query(
            `select id, name, access, max_active, linear_template
             from interactive_session_profiles order by (id = $1) desc`,
            [profileId],
          )
        ).rows,
        [
          { id: profileId, name: "Updated profile" },
          { id: legacyWriterProfileId, name: "Older code profile" },
        ].map(({ id, name }) => ({
          id,
          name,
          access: "private",
          max_active: 4,
          linear_template: null,
        })),
      );
      assert.deepEqual(
        (
          await runtime.query(
            `select id, profile_id, profile_version, origin, requester_identity_id
             from interactive_sessions order by (id = $1) desc`,
            [sessionId],
          )
        ).rows,
        [
          { id: sessionId, profile_id: profileId },
          { id: legacyWriterSessionId, profile_id: legacyWriterProfileId },
        ].map(({ id, profile_id }) => ({
          id,
          profile_id,
          profile_version: 1,
          origin: "web",
          requester_identity_id: null,
        })),
      );
      assert.deepEqual(
        (
          await runtime.query(`select
          (select count(*)::int from member_identities) as identities,
          (select count(*)::int from surface_policies) as policies,
          (select count(*)::int from surface_bindings) as bindings`)
        ).rows,
        [{ identities: 0, policies: 0, bindings: 0 }],
      );
    } finally {
      await runtime.close();
    }
  }, 120_000);

  it("preserves populated build 14 options and migrates certain credential facts", async () => {
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "launch_payload_upgrade",
      through: "0057_run_payload_expiry",
    });
    const project = randomUUID();
    const revisionId = randomUUID();
    const session = randomUUID();
    await poolQuery(
      url,
      `
      insert into organization (id, name, slug) values ('launch-upgrade', 'Launch', 'launch-upgrade');
      insert into projects (id, organization_id, name, slug)
        values ('${project}', 'launch-upgrade', 'Launch', 'launch');
      insert into project_configuration_revisions
        (id, project_id, organization_id, version, source_kind, source_evidence, normalized_configuration, content_hash)
        values ('${revisionId}', '${project}', 'launch-upgrade', 1, 'manual', '{}', '{}', 'launch');
      insert into agent_sessions (id, organization_id, project_id, data)
        values ('${session}', 'launch-upgrade', '${project}',
          '{"creationOptions":{"workspaceTitle":"upgrade-session-options"}}');
    `,
    );
    const reference = "${{\n paseo.connections.github-app.token \t}}";
    const base = { env: { TOKEN: reference } };
    const intents = [
      { prompt: "upgrade-launch-intent", environment: base },
      { environment: base, env: { TOKEN: "plain" } },
      { environment: {}, env: { TOKEN: "prefix " + reference + reference } },
      { environment: {}, github: {} },
      { environment: {} },
      { environment: {}, env: { TOKEN: "${{ broken }}" } },
      { environment: {}, env: { TOKEN: "${{ unterminated" } },
      { environment: {}, env: { TOKEN: "${{ invalid }token }}" } },
      { environment: { env: [] } },
      null,
    ];
    const { runtime } = await postgresDatabaseRuntime(url);
    try {
      for (const [index, intent] of intents.entries()) {
        await runtime.query(
          `insert into agent_executions (organization_id, project_id, configuration_revision_id,
            status, completed_at, started_at, launch_intent, agent_session_id)
           values ('launch-upgrade', $1, $2, 'succeeded', now(), to_timestamp($3), $4, $5)`,
          [project, revisionId, index, intent, session],
        );
      }
      await runtime.migrate();
      const result = await runtime.query(
        `select used_temporary_credentials as fact, launch_intent as intent,
           launch_intent_expired_at as expired from agent_executions order by started_at`,
      );
      assert.deepEqual(
        result.rows.map((row) => row["fact"]),
        [null, false, null, true, false, null, null, null, null, null],
      );
      assert.deepEqual(
        result.rows.map((row) => row["intent"]),
        intents,
      );
      assert.ok(result.rows.every((row) => row["expired"] === null));
      const options = await runtime.query(
        `select creation_options as options, data -> 'creationOptions' as embedded, options_reduced_at
         from agent_sessions where id = $1`,
        [session],
      );
      const full = { workspaceTitle: "upgrade-session-options" };
      assert.deepEqual(options.rows, [{ options: full, embedded: full, options_reduced_at: null }]);
    } finally {
      await runtime.close();
    }
  });

  it("upgrades populated run and key tables before adding timeline foreign keys", async () => {
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "run_progress_upgrade",
      through: "0052_webhook_keys",
    });
    await poolQuery(
      url,
      `
      insert into organization (id, name, slug) values ('timeline-organization', 'Timeline', 'timeline');
      insert into projects (id, organization_id, name, slug)
        values ('10000000-0000-4000-8000-000000000001', 'timeline-organization', 'Timeline', 'timeline');
      insert into project_configuration_revisions
        (id, project_id, organization_id, version, source_kind, source_evidence, normalized_configuration, content_hash)
        values ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
          'timeline-organization', 1, 'manual', '{}', '{}', 'timeline');
      insert into provider_event_receipts (id, organization_id, provider, delivery_id, source, payload)
        values ('30000000-0000-4000-8000-000000000001', 'timeline-organization', 'manual', 'timeline', 'manual.run', '{}');
      insert into trigger_runs
        (id, organization_id, project_id, configuration_revision_id, provider_event_receipt_id,
         configured_trigger_name, status, prompt, deadline_at, completed_at)
        values ('40000000-0000-4000-8000-000000000001', 'timeline-organization',
          '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001',
          '30000000-0000-4000-8000-000000000001', 'timeline', 'succeeded', '', now(), now());
      insert into organization_api_keys (organization_id, name, prefix, verifier, scopes, actor)
        values ('timeline-organization', 'Existing', 'timeline', 'verifier', ARRAY['events:send'], 'sender');
    `,
    );
    const upgraded = await createDatabase(url);
    try {
      assert.deepEqual(
        await upgraded.appendRunTimelineEvent({
          organizationId: "timeline-organization",
          triggerRunId: "40000000-0000-4000-8000-000000000001",
          kind: "run_started",
          at: new Date(),
          origin: "derived",
          data: { trigger: "timeline", steps: 0 },
        }),
        { seq: 1, inserted: true },
      );
      for (const scope of API_KEY_SCOPES) {
        await poolQuery(url, `update organization_api_keys set scopes = $1`, [[scope]]);
      }
      await poolQuery(url, `update organization_api_keys set scopes = $1`, [[...API_KEY_SCOPES]]);
      for (const scopes of [[], ["unknown:scope"], ["runs:read", "unknown:scope"]]) {
        await assert.rejects(
          poolQuery(url, `update organization_api_keys set scopes = $1`, [scopes]),
          /organization_api_keys_scopes_check/,
        );
      }
      assert.equal((await poolQuery(url, `select id from trigger_runs`)).rowCount, 1);
      assert.equal((await poolQuery(url, `select id from organization_api_keys`)).rowCount, 1);
    } finally {
      await upgraded.close();
    }
  }, 120_000);
  it("adds nullable receipt fences over populated launch-expiry rows", async () => {
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "receipt_expiry_upgrade",
      through: "0058_launch_payload_expiry",
    });
    await poolQuery(
      url,
      `insert into organization (id, name, slug) values ('receipt-upgrade','Receipts','receipt-upgrade');
       insert into provider_event_receipts
         (organization_id, provider, delivery_id, signature_hash, source, payload, accepted_routes)
       values ('receipt-upgrade', 'github', 'delivery', 'signature', 'github.issues',
               '{"body":"original"}', '[{"historical":true}]');
       insert into github_installation_syncs
         (kind, provider_application_id, installation_id, delivery_id, signature_hash, source, payload, retry_at)
       values ('webhook','app',1,'sync-delivery','sync-signature','github.installation','{"body":"original sync"}',null);
       insert into github_notification_cursors (source, since, next_poll_at, last_error, last_error_at)
       values ('notifications',now(),now(),'old diagnostic',now());`,
    );
    const before = await poolQuery<{ value: Record<string, unknown> }>(
      url,
      "select to_jsonb(receipt) as value from provider_event_receipts receipt",
    );
    const baseline = await poolQuery<{ hash: string }>(
      url,
      "select hash from drizzle.__drizzle_migrations order by id",
    );
    assert.equal(baseline.rows.length, 59);
    const receiptMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, "0059_run_payload_expiry_receipts.sql"),
    );
    const checklistMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, "0060_home_checklist_completion.sql"),
    );
    const activityOrderMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, "0061_trigger_runs_activity_order.sql"),
    );
    const runCancellationMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, "0062_run_cancellation.sql"),
    );
    const sessionsMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, "0063_interactive_sessions.sql"),
    );
    const triggerNameOrderMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, `${TRIGGER_NAME_ORDER_MIGRATION}.sql`),
    );
    const webhookLookupMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, `${ACTIVITY_WEBHOOK_LOOKUP_MIGRATION}.sql`),
    );
    const droppedEventActivityMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, `${DROPPED_EVENT_ACTIVITY_MIGRATION}.sql`),
    );
    const replyMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, `${LINEAR_RUN_REPLIES_MIGRATION}.sql`),
    );
    const database = await createDatabase(url);
    try {
      const migrated = await poolQuery<{ hash: string }>(
        url,
        "select hash from drizzle.__drizzle_migrations order by id",
      );
      assert.equal(migrated.rowCount, baseline.rows.length + 32);
      assert.deepEqual(migrated.rows, [
        ...baseline.rows,
        { hash: createHash("sha256").update(receiptMigration).digest("hex") },
        { hash: createHash("sha256").update(checklistMigration).digest("hex") },
        { hash: createHash("sha256").update(activityOrderMigration).digest("hex") },
        { hash: createHash("sha256").update(runCancellationMigration).digest("hex") },
        { hash: createHash("sha256").update(sessionsMigration).digest("hex") },
        { hash: createHash("sha256").update(triggerNameOrderMigration).digest("hex") },
        { hash: createHash("sha256").update(webhookLookupMigration).digest("hex") },
        { hash: createHash("sha256").update(droppedEventActivityMigration).digest("hex") },
        { hash: createHash("sha256").update(replyMigration).digest("hex") },
        { hash: await migrationHash(SURFACE_PERSISTENCE_MIGRATION) },
        { hash: await migrationHash(ACCOUNT_ATTENTION_STATE_MIGRATION) },
        { hash: await migrationHash(TRIGGER_WEBHOOK_KEY_EXPIRY_MIGRATION) },
        { hash: await migrationHash(DAEMON_VERSION_MIGRATION) },
        { hash: await migrationHash(TERMINAL_NOTIFICATION_RETRIES_MIGRATION) },
        { hash: await migrationHash(WORKFLOW_WORKER_LOAD_MIGRATION) },
        { hash: await migrationHash(DAEMON_CONNECTION_ID_MIGRATION) },
        { hash: await migrationHash(DAEMON_LAST_CLOSE_MIGRATION) },
        { hash: await migrationHash(API_KEY_CREATOR_ACCESS_MIGRATION) },
        { hash: await migrationHash(TRIGGER_DELETION_MIGRATION) },
        { hash: await migrationHash(ALERTS_MIGRATION) },
        { hash: await migrationHash(STORED_KEYS_MIGRATION) },
        { hash: await migrationHash(AGENT_USAGE_MIGRATION) },
        { hash: await migrationHash(CONCURRENCY_MIGRATION) },
        { hash: await migrationHash(SIGNED_WEBHOOKS_MIGRATION) },
        { hash: await migrationHash(TRIGGER_LIMITS_MIGRATION) },
        { hash: await migrationHash(HELD_REPLIES_MIGRATION) },
        { hash: await migrationHash(DAEMON_AGENT_LIMIT_MIGRATION) },
        { hash: await migrationHash(REPEAT_MIGRATION) },
        { hash: await migrationHash(DAILY_SUMMARY_MIGRATION) },
        { hash: await migrationHash(ENTITLEMENT_SEQUENCE_MIGRATION) },
        { hash: await migrationHash(SCRIPT_TOKEN_LEASE_MIGRATION) },
        { hash: await migrationHash(RUN_WORKSPACE_MIGRATION) },
      ]);
      assert.deepEqual(
        (await poolQuery(url, "select home_checklist_completed_at from organization")).rows,
        [{ home_checklist_completed_at: null }],
      );
      assert.deepEqual(
        (
          await poolQuery(
            url,
            "select settled_at, audit_link, payload_expired_at, payload from github_installation_syncs",
          )
        ).rows,
        [
          {
            settled_at: null,
            audit_link: null,
            payload_expired_at: null,
            payload: { body: "original sync" },
          },
        ],
      );
      assert.deepEqual(
        (
          await poolQuery(
            url,
            "select last_error, diagnostic_expired_at from github_notification_cursors",
          )
        ).rows,
        [{ last_error: "old diagnostic", diagnostic_expired_at: null }],
      );
      const after = await poolQuery<{ value: object }>(
        url,
        "select to_jsonb(receipt) as value from provider_event_receipts receipt",
      );
      assert.deepEqual(after.rows, [
        {
          value: {
            ...before.rows[0]?.value,
            started_by_user_id: null,
            payload_expiry_state: null,
            payload_expired_at: null,
            manual_replay_binding: null,
            pre_routing_drop: null,
          },
        },
      ]);
      for (const set of [
        "payload_expiry_state = 'expired'",
        "payload_expired_at = now()",
        "payload_expiry_state = 'invalid', payload_expired_at = now()",
      ]) {
        await assert.rejects(
          poolQuery(url, `update provider_event_receipts set ${set}`),
          /provider_event_receipts_payload_expiry_check/u,
        );
      }
    } finally {
      await database.close();
    }
  }, 120_000);

  it("adds reporter scheduling and expiry markers over populated release-10 rows", async () => {
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "release_10_progress_upgrade",
      through: "0054_timeline_accounting_batches",
    });
    const messages = () =>
      poolQuery<{ message: Record<string, unknown> }>(
        url,
        `select to_jsonb(progress) as message from run_progress_messages progress order by state`,
      );
    const journal = () =>
      poolQuery<{ hash: string }>(url, `select hash from drizzle.__drizzle_migrations order by id`);

    await poolQuery(
      url,
      `
      insert into organization (id, name, slug) values ('release-10', 'Release 10', 'release-10');
      insert into projects (id, organization_id, name, slug)
        values ('10000000-0000-4000-8000-000000000001', 'release-10', 'Progress', 'progress');
      insert into project_configuration_revisions
        (id, project_id, organization_id, version, source_kind, source_evidence, normalized_configuration, content_hash)
        values ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
          'release-10', 1, 'manual', '{}', '{}', 'progress');
      with receipts as (
        insert into provider_event_receipts (organization_id, provider, delivery_id, source, payload)
        values ('release-10', 'linear', 'active', 'linear.issue', '{}'),
               ('release-10', 'linear', 'finished', 'linear.issue', '{}')
        returning id, delivery_id
      ), runs as (
        insert into trigger_runs
          (organization_id, project_id, configuration_revision_id, provider_event_receipt_id,
           configured_trigger_name, status, prompt, deadline_at, completed_at)
        select 'release-10', '10000000-0000-4000-8000-000000000001',
          '20000000-0000-4000-8000-000000000001', id, delivery_id,
          case when delivery_id = 'active' then 'running' else 'succeeded' end, '',
          now() + interval '1 hour', case when delivery_id = 'finished' then now() end
        from receipts
        returning id, configured_trigger_name
      )
      insert into run_progress_messages
        (trigger_run_id, organization_id, provider, state, external_ref, version, edit_count,
         compensation_requested_gen, compensation_done_gen)
      select id, 'release-10', 'linear', configured_trigger_name,
        jsonb_build_object('id', configured_trigger_name), 7, 3, 4, 1
      from runs;
    `,
    );
    const before = await messages();
    const releasedJournal = await journal();
    assert.equal(before.rowCount, 2);

    const upgraded = await createDatabase(url);
    await upgraded.close();

    const reporterMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, "0055_run_progress_reporter.sql"),
      "utf8",
    );
    const signingMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, "0056_webhook_signatures.sql"),
      "utf8",
    );
    const expiryMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, "0057_run_payload_expiry.sql"),
      "utf8",
    );
    const launchExpiryMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, "0058_launch_payload_expiry.sql"),
      "utf8",
    );
    const receiptExpiryMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, "0059_run_payload_expiry_receipts.sql"),
      "utf8",
    );
    const checklistMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, "0060_home_checklist_completion.sql"),
      "utf8",
    );
    const activityOrderMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, "0061_trigger_runs_activity_order.sql"),
      "utf8",
    );
    const runCancellationMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, "0062_run_cancellation.sql"),
    );
    const sessionsMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, "0063_interactive_sessions.sql"),
    );
    const triggerNameOrderMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, `${TRIGGER_NAME_ORDER_MIGRATION}.sql`),
    );
    const webhookLookupMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, `${ACTIVITY_WEBHOOK_LOOKUP_MIGRATION}.sql`),
    );
    const droppedEventActivityMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, `${DROPPED_EVENT_ACTIVITY_MIGRATION}.sql`),
    );
    const replyMigration = await readFile(
      join(DRIZZLE_MIGRATIONS, `${LINEAR_RUN_REPLIES_MIGRATION}.sql`),
    );
    assert.deepEqual((await journal()).rows, [
      ...releasedJournal.rows,
      { hash: createHash("sha256").update(reporterMigration).digest("hex") },
      { hash: createHash("sha256").update(signingMigration).digest("hex") },
      { hash: createHash("sha256").update(expiryMigration).digest("hex") },
      { hash: createHash("sha256").update(launchExpiryMigration).digest("hex") },
      { hash: createHash("sha256").update(receiptExpiryMigration).digest("hex") },
      { hash: createHash("sha256").update(checklistMigration).digest("hex") },
      { hash: createHash("sha256").update(activityOrderMigration).digest("hex") },
      { hash: createHash("sha256").update(runCancellationMigration).digest("hex") },
      { hash: createHash("sha256").update(sessionsMigration).digest("hex") },
      { hash: createHash("sha256").update(triggerNameOrderMigration).digest("hex") },
      { hash: createHash("sha256").update(webhookLookupMigration).digest("hex") },
      { hash: createHash("sha256").update(droppedEventActivityMigration).digest("hex") },
      { hash: createHash("sha256").update(replyMigration).digest("hex") },
      { hash: await migrationHash(SURFACE_PERSISTENCE_MIGRATION) },
      { hash: await migrationHash(ACCOUNT_ATTENTION_STATE_MIGRATION) },
      { hash: await migrationHash(TRIGGER_WEBHOOK_KEY_EXPIRY_MIGRATION) },
      { hash: await migrationHash(DAEMON_VERSION_MIGRATION) },
      { hash: await migrationHash(TERMINAL_NOTIFICATION_RETRIES_MIGRATION) },
      { hash: await migrationHash(WORKFLOW_WORKER_LOAD_MIGRATION) },
      { hash: await migrationHash(DAEMON_CONNECTION_ID_MIGRATION) },
      { hash: await migrationHash(DAEMON_LAST_CLOSE_MIGRATION) },
      { hash: await migrationHash(API_KEY_CREATOR_ACCESS_MIGRATION) },
      { hash: await migrationHash(TRIGGER_DELETION_MIGRATION) },
      { hash: await migrationHash(ALERTS_MIGRATION) },
      { hash: await migrationHash(STORED_KEYS_MIGRATION) },
      { hash: await migrationHash(AGENT_USAGE_MIGRATION) },
      { hash: await migrationHash(CONCURRENCY_MIGRATION) },
      { hash: await migrationHash(SIGNED_WEBHOOKS_MIGRATION) },
      { hash: await migrationHash(TRIGGER_LIMITS_MIGRATION) },
      { hash: await migrationHash(HELD_REPLIES_MIGRATION) },
      { hash: await migrationHash(DAEMON_AGENT_LIMIT_MIGRATION) },
      { hash: await migrationHash(REPEAT_MIGRATION) },
      { hash: await migrationHash(DAILY_SUMMARY_MIGRATION) },
      { hash: await migrationHash(ENTITLEMENT_SEQUENCE_MIGRATION) },
      { hash: await migrationHash(SCRIPT_TOKEN_LEASE_MIGRATION) },
      { hash: await migrationHash(RUN_WORKSPACE_MIGRATION) },
    ]);
    assert.deepEqual(
      (
        await poolQuery<{ indexdef: string }>(
          url,
          "select indexdef from pg_indexes where indexname = 'trigger_runs_organization_created_id_idx'",
        )
      ).rows.length,
      1,
    );
    const runs = await poolQuery(
      url,
      `select payload_expired_at, payload_expiry_state, payload_summary,
              terminal_notification_attempts, terminal_notification_next_attempt_at,
              terminal_notification_abandoned_at from trigger_runs`,
    );
    assert.equal(runs.rowCount, 2);
    assert.ok(
      runs.rows.every(
        (row) =>
          row["terminal_notification_attempts"] === 0 &&
          row["terminal_notification_next_attempt_at"] === null &&
          row["terminal_notification_abandoned_at"] === null &&
          row["payload_expired_at"] === null &&
          row["payload_expiry_state"] === null &&
          row["payload_summary"] === null,
      ),
    );

    assert.deepEqual(
      (await messages()).rows,
      before.rows.map(({ message }) => ({
        message: {
          ...message,
          last_regular_attempt_at: null,
          last_regular_reservation_version: null,
          failed_edits: 0,
          final_failures: 0,
          retry_at: null,
          credential_key: null,
          credential_retry_at: null,
          credential_rejected_until: null,
          settle_at: null,
          repeat_final: false,
        },
      })),
    );
    assert.deepEqual(
      (
        await poolQuery<{ indexname: string }>(
          url,
          `select indexname from pg_indexes
           where schemaname = 'public' and tablename = 'run_progress_messages'
             and indexname in ('run_progress_messages_credential_idx', 'run_progress_messages_settle_idx')
           order by indexname`,
        )
      ).rows,
      [
        { indexname: "run_progress_messages_credential_idx" },
        { indexname: "run_progress_messages_settle_idx" },
      ],
    );
  }, 120_000);

  it("preserves populated legacy scopes and enforces signed key, tenant and slot constraints", async () => {
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "webhook_signing_upgrade",
      through: "0055_run_progress_reporter",
    });
    await poolQuery(
      url,
      `
      insert into organization (id, name, slug) values ('signing-a', 'A', 'signing-a'), ('signing-b', 'B', 'signing-b');
      insert into organization_api_keys (organization_id, name, prefix, verifier, scopes, actor)
      values ('signing-a', 'Timeline', 'legacy-reader', 'legacy-verifier',
              ARRAY['runs:read','runs:dispatch','events:send'], 'sender');
    `,
    );
    const { runtime, locks } = await postgresDatabaseRuntime(url);
    try {
      await runtime.migrate();
      const journal = await runtime.query("select id from drizzle.__drizzle_migrations");
      assert.equal(journal.rowCount, (await readMigrationJournal()).entries.length);
      const settings = readWebhookSigningSettings({
        PASEO_HUB_WEBHOOK_HMAC_ENABLED: "true",
        PASEO_HUB_WEBHOOK_GITHUB_SIGNATURES_ENABLED: "true",
        PASEO_HUB_WEBHOOK_HMAC_ORGANIZATION_IDS: '["signing-a"]',
        PASEO_HUB_WEBHOOK_HMAC_KEYRING: JSON.stringify({
          local: Buffer.alloc(32, 0x11).toString("base64"),
        }),
        PASEO_HUB_WEBHOOK_HMAC_ACTIVE_KEY_ID: "local",
      });
      const keys = new OrganizationApiKeys(runtime, locks, settings);
      const [legacy] = await keys.list("signing-a");
      assert.deepEqual(legacy?.scopes, ["runs:read", "runs:dispatch", "events:send"]);
      assert.equal(legacy?.authentication, undefined);
      const parent = `insert into organization_api_keys
        (id,organization_id,name,prefix,verifier,scopes,actor,allowed_triggers,
          webhook_auth_mode,webhook_signature_profile,webhook_target_trigger_id)
        values ($1,'signing-a','Signed','new-signer','unused',$2,'sender',$3,$4,$5,$6)`;
      const id = randomUUID();
      const target = randomUUID();
      for (const args of [
        [["events:send", "runs:read"], ["test"], "hmac", "github_sha256", target],
        [["events:send"], ["test"], "hmac", null, target],
        [["events:send"], [null], "hmac", "github_sha256", target],
        [["events:send"], ["test"], "hmac", "github_sha256", null],
      ])
        await assert.rejects(
          runtime.query(parent, [id, ...args]),
          /organization_api_keys_webhook_auth_check/u,
        );
      await runtime.query(parent, [id, ["events:send"], ["test"], "hmac", "github_sha256", target]);
      const created = await runtime.transaction((client) =>
        keys.signing.create(client, "signing-a", id, {
          mode: "hmac",
          profile: "github_sha256",
          targetTriggerId: target,
        }),
      );
      const storeVersion = `insert into organization_webhook_secrets
        (organization_id,api_key_id,slot,version_id,master_key_id,salt,accept_until) values ($1,$2,$3,$4,'local',$5,$6)`;
      const salt = Buffer.alloc(32, 0x22).toString("base64url");
      await assert.rejects(
        runtime.query(storeVersion, ["signing-b", id, "previous", randomUUID(), salt, new Date()]),
        /organization_webhook_secrets_parent_fk/u,
      );
      await assert.rejects(
        runtime.query(storeVersion, ["signing-a", id, "current", randomUUID(), salt, null]),
        /organization_webhook_secrets_api_key_id_slot_pk/u,
      );
      await assert.rejects(
        runtime.query(storeVersion, ["signing-a", id, "previous", randomUUID(), salt, null]),
        /organization_webhook_secrets_slot_check/u,
      );
      const databaseDump = await postgres.exec([
        "pg_dump",
        "-U",
        postgres.getUsername(),
        "-d",
        new URL(url).pathname.slice(1),
        "--data-only",
        "-t",
        "organization_api_keys",
        "-t",
        "organization_webhook_secrets",
      ]);
      assert.equal(databaseDump.exitCode, 0);
      assert.ok(databaseDump.output.includes(id));
      assert.ok(created.signingSecret !== undefined);
      assert.ok(!databaseDump.output.includes(created.signingSecret));
      assert.ok(!databaseDump.output.includes(settings.keyring.get("local")!.toString("base64")));

      await assertSigningRestore({
        postgres,
        originalUrl: url,
        keys,
        signerId: id,
        secret: created.signingSecret,
        settings,
      });
      const current = created.authentication.currentVersionId!;
      const rotate = () =>
        runtime.transaction((client) =>
          keys.signing.rotate(client, "signing-a", {
            id,
            expectedCurrentVersionId: current,
            overlapSeconds: 0,
          }),
        );
      const rotations = await Promise.allSettled([rotate(), rotate()]);
      const winner = rotations.find((rotation) => rotation.status === "fulfilled");
      assert.ok(winner);
      assert.equal(winner.value.authentication.previousVersionId, null);
      assert.equal(rotations.filter((rotation) => rotation.status === "fulfilled").length, 1);
      const stale = rotations.find((rotation) => rotation.status === "rejected");
      assert.ok(stale);
      assert.match(String(stale.reason), /signing_version_changed/u);
      assert.equal(
        (
          await runtime.query("select 1 from organization_webhook_secrets where api_key_id = $1", [
            id,
          ])
        ).rowCount,
        1,
      );

      const parentLocked = Promise.withResolvers<void>();
      const releaseParent = Promise.withResolvers<void>();
      const revocation = runtime.transaction(async (client) => {
        await client.query("select id from organization_api_keys where id = $1 for update", [id]);
        parentLocked.resolve();
        await releaseParent.promise;
        await client.query("update organization_api_keys set revoked_at = now() where id = $1", [
          id,
        ]);
        await client.query("delete from organization_webhook_secrets where api_key_id = $1", [id]);
      });
      await parentLocked.promise;
      const competingRotation = runtime.transaction((client) =>
        keys.signing.rotate(client, "signing-a", {
          id,
          expectedCurrentVersionId: winner.value.authentication.currentVersionId!,
          overlapSeconds: 3600,
        }),
      );
      const rejected = assert.rejects(competingRotation, /api_key_unavailable/u);
      try {
        const until = performance.now() + 5000;
        let waiting = false;
        while (!waiting && performance.now() < until) {
          const waits = await runtime.query(
            "select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%organization_api_keys%for update%'",
          );
          waiting = waits.rowCount > 0;
        }
        assert.ok(
          waiting,
          "rotation must wait on the locked parent on a separate pooled connection",
        );
      } finally {
        releaseParent.resolve();
        await Promise.all([revocation, rejected]);
      }
      assert.equal(
        (
          await runtime.query("select 1 from organization_webhook_secrets where api_key_id = $1", [
            id,
          ])
        ).rowCount,
        0,
      );
    } finally {
      await runtime.close();
    }
  }, 120_000);

  it("adds nullable API key identity while enforcing actor and scope constraints", async () => {
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "webhook_key_identity",
      through: "0051_github_notification_status",
    });
    await poolQuery(
      url,
      `insert into organization (id, name, slug)
         values ('organization-keys', 'Key organization', 'key-organization');
       insert into organization_api_keys
         (organization_id, name, prefix, verifier, scopes)
         values ('organization-keys', 'Legacy key', 'migration-key', 'migration-verifier',
                 ARRAY['runs:dispatch'])`,
    );

    const upgraded = await createDatabase(url);
    await upgraded.close();

    assert.deepEqual(
      (
        await poolQuery<{ actor: string | null; allowed_triggers: string[] | null }>(
          url,
          `select actor, allowed_triggers from organization_api_keys`,
        )
      ).rows,
      [{ actor: null, allowed_triggers: null }],
    );
    await poolQuery(
      url,
      `update organization_api_keys
       set actor = 'ci.partner-1', allowed_triggers = ARRAY['build-finished', 'deploy_check'],
           scopes = ARRAY['events:send']`,
    );
    assert.deepEqual(
      (
        await poolQuery<{ actor: string; allowed_triggers: string[]; scopes: string[] }>(
          url,
          `select actor, allowed_triggers, scopes from organization_api_keys`,
        )
      ).rows,
      [
        {
          actor: "ci.partner-1",
          allowed_triggers: ["build-finished", "deploy_check"],
          scopes: ["events:send"],
        },
      ],
    );
    for (const actor of ["a", "0", "a".repeat(63)]) {
      await poolQuery(url, `update organization_api_keys set actor = $1`, [actor]);
    }
    for (const actor of ["", "-ci", "_ci", ".ci", "CI", "ci partner", "a".repeat(64)]) {
      await assert.rejects(
        poolQuery(url, `update organization_api_keys set actor = $1`, [actor]),
        /organization_api_keys_actor_check/,
      );
    }
    for (const scopes of [[], ["unknown:scope"], ["events:send", "unknown:scope"]]) {
      await assert.rejects(
        poolQuery(url, `update organization_api_keys set scopes = $1`, [scopes]),
        /organization_api_keys_scopes_check/,
      );
    }
    await poolQuery(url, `update organization_api_keys set actor = null, allowed_triggers = null`);
  }, 120_000);

  it("promotes unambiguous daemon names to slugs without inventing collision aliases", async () => {
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "daemon_friendly_slug",
      through: "0015_certain_gateway",
    });
    await poolQuery(
      url,
      `insert into organization (id, name, slug)
         values ('organization-daemons', 'Daemon organization', 'daemon-organization');
       insert into machines (id, org_id, source, status) values
         ('30000000-0000-4000-8000-000000000020', 'organization-daemons', '{}', 'alive'),
         ('30000000-0000-4000-8000-000000000021', 'organization-daemons', '{}', 'alive'),
         ('30000000-0000-4000-8000-000000000022', 'organization-daemons', '{}', 'alive');
       insert into daemons
         (id, idempotency_key, enrollment_verifier, slug, machine_id, organization_id,
          server_id, daemon_public_key, credential_verifier, scopes, display_name, status)
       values
         ('40000000-0000-4000-8000-000000000020', 'enrollment-20', 'verifier-20',
          'daemon-40000000', '30000000-0000-4000-8000-000000000020', 'organization-daemons',
          'server-20', 'public-20', 'credential-20', '[]', 'Build Mac', 'active'),
         ('40000000-0000-4000-8000-000000000021', 'enrollment-21', 'verifier-21',
          'daemon-40000001', '30000000-0000-4000-8000-000000000021', 'organization-daemons',
          'server-21', 'public-21', 'credential-21', '[]', 'Shared Mac', 'active'),
         ('40000000-0000-4000-8000-000000000022', 'enrollment-22', 'verifier-22',
          'daemon-40000002', '30000000-0000-4000-8000-000000000022', 'organization-daemons',
          'server-22', 'public-22', 'credential-22', '[]', 'Shared Mac', 'active')`,
    );

    const database = await createDatabase(url);
    await database.close();

    const daemons = await poolQuery<{ id: string; slug: string }>(
      url,
      `select id::text, slug from daemons order by id`,
    );
    assert.deepEqual(daemons.rows, [
      { id: "40000000-0000-4000-8000-000000000020", slug: "build-mac" },
      { id: "40000000-0000-4000-8000-000000000021", slug: "daemon-40000001" },
      { id: "40000000-0000-4000-8000-000000000022", slug: "daemon-40000002" },
    ]);
    assert.equal(
      (
        await poolQuery<{ count: number }>(
          url,
          `select count(*)::integer as count from information_schema.columns
           where table_name = 'daemons' and column_name = 'display_name'`,
        )
      ).rows[0]?.count,
      0,
    );
  }, 120_000);

  it("migrates production-shaped identity state without changing durable identities", async () => {
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "exact_phase_zero_identity",
      through: "0000_phase_0_spine",
    });
    await seedHistoricalIdentity(url);

    const upgraded = await createDatabase(url);
    await upgraded.close();

    assert.deepEqual(await exactIdentitySnapshot(url), {
      accountId: "account-phase-zero",
      activeOrganizationId: "organization-phase-zero",
      invitationCreated: true,
      invitationId: "invitation-phase-zero",
      invitationRole: "member",
      invitationStatus: "pending",
      memberId: "member-phase-zero",
      memberRole: "owner",
      organizationId: "organization-phase-zero",
      sessionId: "session-phase-zero",
      userId: "user-phase-zero",
    });
  }, 120_000);

  it("destructively cuts over legacy execution evidence while preserving attachments and authorities", async () => {
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "phase_six_destructive_cutover",
      through: "0017_clever_sasquatch",
    });
    await poolQuery(
      url,
      `insert into organization (id, name, slug)
         values ('phase-six-org', 'Phase Six', 'phase-six');
       insert into projects
         (id, organization_id, name, slug, status, created_at, updated_at)
       values
         ('60000000-0000-4000-8000-000000000001', 'phase-six-org', 'Phase Six', 'phase-six',
          'active', now(), now());
       insert into project_configuration_revisions
         (id, project_id, organization_id, version, source_kind, source_evidence,
          normalized_configuration, content_hash)
       values
         ('70000000-0000-4000-8000-000000000001',
          '60000000-0000-4000-8000-000000000001', 'phase-six-org', 1, 'manual', '{}',
          '{"environments":[],"triggers":[]}', 'phase-six-config');
       update projects
       set active_configuration_revision_id = '70000000-0000-4000-8000-000000000001'
       where id = '60000000-0000-4000-8000-000000000001';
       insert into project_configuration_sources
         (organization_id, project_id, kind, automatic_deployment_enabled)
       values
         ('phase-six-org', '60000000-0000-4000-8000-000000000001', 'manual', false);
       insert into github_connections
         (id, organization_id, installation_id, slug, account_id, account_login,
          account_type, status)
       values
         ('80000000-0000-4000-8000-000000000001', 'phase-six-org', 960001,
          'phase-six-github', 'phase-six-account', 'phase-six', 'Organization', 'active');
       insert into machines (id, org_id, source, status)
       values
         ('90000000-0000-4000-8000-000000000001', 'phase-six-org',
          '{"kind":"daemon","daemonId":"90000000-0000-4000-8000-000000000002"}', 'alive');
       insert into daemons
         (id, idempotency_key, enrollment_verifier, slug, machine_id, organization_id,
          server_id, daemon_public_key, credential_verifier, scopes, status)
       values
         ('90000000-0000-4000-8000-000000000002', 'phase-six-enrollment',
          'phase-six-enrollment-verifier', 'phase-six-daemon',
          '90000000-0000-4000-8000-000000000001', 'phase-six-org', 'phase-six-server',
          'phase-six-public-key', 'phase-six-credential', '["hub.execution.*"]', 'active');
       insert into daemon_enrollment_tokens
         (id, verifier, organization_id, expires_at)
       values
         ('90000000-0000-4000-8000-000000000003', 'phase-six-token-verifier',
          'phase-six-org', now() + interval '1 day');
       insert into provider_event_receipts
         (id, organization_id, provider, connection_id, resource_id, delivery_id,
          source, payload)
       values
         ('a0000000-0000-4000-8000-000000000001', 'phase-six-org', 'github',
          '80000000-0000-4000-8000-000000000001', '960002', 'phase-six-delivery',
          'github.push', '{}');
       insert into triggers
         (id, delivery_id, source, repo, payload, received_at, organization_id,
          project_id, configuration_revision_id, connection_id, resource_id, receipt_id)
       values
         ('a1000000-0000-4000-8000-000000000001', 'phase-six-delivery', 'github.push',
          'getpaseo/hub', '{}', now(), 'phase-six-org',
          '60000000-0000-4000-8000-000000000001',
          '70000000-0000-4000-8000-000000000001',
          '80000000-0000-4000-8000-000000000001', '960002',
          'a0000000-0000-4000-8000-000000000001');
       insert into attachment_capabilities
         (id, trigger_id, organization_id, connection_id, provider, source_id, locator, filename)
       values
         ('a2000000-0000-4000-8000-000000000001',
          'a1000000-0000-4000-8000-000000000001', 'phase-six-org',
          '80000000-0000-4000-8000-000000000001', 'slack', 'file-1', '{}', 'file.txt');
       insert into agent_executions
         (id, organization_id, project_id, status, configuration_revision_id,
          trigger_id, trigger_connection_id, trigger_resource_id)
       values
         ('a4000000-0000-4000-8000-000000000001', 'phase-six-org',
          '60000000-0000-4000-8000-000000000001', 'running',
          '70000000-0000-4000-8000-000000000001',
          'a1000000-0000-4000-8000-000000000001',
          '80000000-0000-4000-8000-000000000001', '960002')`,
    );

    const before = await poolQuery<{
      project_id: string;
      connection_id: string;
      daemon_id: string;
      machine_id: string;
      enrollment_id: string;
    }>(
      url,
      `select project.id::text as project_id,
              (select id::text from github_connections where organization_id = project.organization_id) as connection_id,
              (select id::text from daemons where organization_id = project.organization_id) as daemon_id,
              (select id::text from machines where org_id = project.organization_id) as machine_id,
              (select id::text from daemon_enrollment_tokens where organization_id = project.organization_id) as enrollment_id
       from projects project
       where project.id = '60000000-0000-4000-8000-000000000001'`,
    );

    const database = await createDatabase(url);
    await database.close();

    assert.deepEqual(
      (
        await poolQuery<{
          triggers: string | null;
          trigger_id: string | null;
          trigger_connection_id: string | null;
          trigger_resource_id: string | null;
          provider_receipts: number;
          attachments: number;
          runs: number;
          steps: number;
          wakeups: number;
          executions: number;
        }>(
          url,
          `select to_regclass('public.triggers')::text as triggers,
                  (select column_name from information_schema.columns
                   where table_name = 'trigger_runs' and column_name = 'trigger_id') as trigger_id,
                  (select column_name from information_schema.columns
                   where table_name = 'agent_executions' and column_name = 'trigger_connection_id') as trigger_connection_id,
                  (select column_name from information_schema.columns
                   where table_name = 'agent_executions' and column_name = 'trigger_resource_id') as trigger_resource_id,
                  (select count(*)::integer from provider_event_receipts) as provider_receipts,
                  (select count(*)::integer from attachment_capabilities
                   where provider_event_receipt_id = 'a0000000-0000-4000-8000-000000000001') as attachments,
                  (select count(*)::integer from trigger_runs) as runs,
                  (select count(*)::integer from workflow_step_runs) as steps,
                  (select count(*)::integer from workflow_wakeups) as wakeups,
                  (select count(*)::integer from agent_executions) as executions`,
        )
      ).rows,
      [
        {
          triggers: null,
          trigger_id: null,
          trigger_connection_id: null,
          trigger_resource_id: null,
          provider_receipts: 1,
          attachments: 1,
          runs: 0,
          steps: 0,
          wakeups: 0,
          executions: 0,
        },
      ],
    );
    assert.deepEqual(
      (
        await poolQuery<{
          project_id: string;
          connection_id: string;
          daemon_id: string;
          machine_id: string;
          enrollment_id: string;
        }>(
          url,
          `select project.id::text as project_id,
                  (select id::text from github_connections where organization_id = project.organization_id) as connection_id,
                  (select id::text from daemons where organization_id = project.organization_id) as daemon_id,
                  (select id::text from machines where org_id = project.organization_id) as machine_id,
                  (select id::text from daemon_enrollment_tokens where organization_id = project.organization_id) as enrollment_id
           from projects project
           where project.id = '60000000-0000-4000-8000-000000000001'`,
        )
      ).rows,
      before.rows,
    );
  }, 120_000);

  it("migrates a production-shaped legacy database without changing durable identities", async () => {
    const fixture = await createLegacyDatabase(postgres, "legacy_upgrade");
    const before = await durableSnapshot(fixture.url);

    const upgraded = await createDatabase(fixture.url);
    await upgraded.close();
    const after = await durableSnapshot(fixture.url);

    assert.deepEqual(after, before);
    const journal = await readMigrationJournal();
    assert.deepEqual(await historicalShape(fixture.url), {
      authTables: 7,
      drizzleMigrations: journal.entries.length,
      legacyArtifacts: null,
      legacyOperatorPrincipals: null,
      bootstrapOrganizationId: fixture.organizationId,
      legacyJournalEntries: 8,
      organizationIds: [fixture.organizationId],
      daemonInvariantChecks: 2,
      enrollmentOrganizationNullable: "YES",
      idleDeadlineNullable: "YES",
      pendingExecutionsWithoutLegacyDeadline: 0,
      unownedEnrollmentTokens: 0,
    });

    const rerun = await createDatabase(fixture.url);
    await rerun.close();
    assert.deepEqual(await durableSnapshot(fixture.url), before);

    const productionDatabase = await createDatabase(fixture.url);
    const upgrade = await LegacyUpgrade.start(
      productionDatabase,
      fixture.organizationId,
      fixture.legacyToken,
      fixture.url,
    );
    try {
      assert.equal(await upgrade.issueEnrollmentToken(), 201);
      assert.equal(await upgrade.enrollLegacyDaemon(), 200);
      assert.equal(await upgrade.installConfiguration(), 201);
      const missingTrigger = await upgrade.runManualTrigger();
      assert.equal(missingTrigger.status, 404);
      assert.equal(
        z.object({ code: z.literal("trigger_not_found") }).parse(missingTrigger.body).code,
        "trigger_not_found",
      );
    } finally {
      await upgrade.stop();
    }
  });

  it("attaches a migrated customer organization before removing its principal binding", async () => {
    const fixture = await createLegacyDatabase(postgres, "legacy_bootstrap_attach");
    const upgraded = await createDatabase(fixture.url);
    await upgraded.close();
    const before = await durableSnapshot(fixture.url);
    const organization = await poolQuery<{ id: string; name: string; members: number }>(
      fixture.url,
      `select organization.id, organization.name,
              (select count(*)::integer from member where member.organization_id = organization.id) as members
       from organization
       where organization.id = $1`,
      [fixture.organizationId],
    );
    assert.deepEqual(organization.rows, [
      { id: fixture.organizationId, name: fixture.organizationId, members: 0 },
    ]);

    const policy: InstanceAuthPolicy = {
      registrationMode: "invite_only",
      organizationCreation: "disabled",
      bootstrap: {
        organizationName: organization.rows[0]!.name,
        ownerEmail: "migrated-owner@example.test",
        ownerPassword: "temporary-migrated-owner-password",
      },
    };
    const bundle = await postgresDatabaseRuntime(fixture.url);
    await new InstanceSetup({
      database: bundle.runtime,
      policy,
      provisioningEntitlements: () => Promise.resolve(UNLIMITED_PROVISIONING),
    }).initializeFromPolicy();
    await bundle.runtime.close();

    assert.deepEqual(await durableSnapshot(fixture.url), before);
    const completion = await poolQuery<{
      organization_id: string;
      owner_email: string;
      owner_must_change_password: boolean;
      principal_table: string | null;
    }>(
      fixture.url,
      `select instance_bootstrap.organization_id,
              "user".email as owner_email,
              "user".must_change_password as owner_must_change_password,
              to_regclass('public.operator_principals')::text as principal_table
       from instance_bootstrap
       join "user" on "user".id = instance_bootstrap.owner_user_id
       where instance_bootstrap.id = 'default'`,
    );
    assert.deepEqual(completion.rows, [
      {
        organization_id: fixture.organizationId,
        owner_email: "migrated-owner@example.test",
        owner_must_change_password: true,
        principal_table: null,
      },
    ]);
  }, 120_000);

  it("preserves historical configuration evidence that can no longer be resolved", async () => {
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "retired_project_evidence",
      through: "0010_classy_strong_guy",
    });
    const client = await createPostgresQueryRuntime(url);

    const activeId = randomUUID();
    const historicalId = randomUUID();
    const machineId = randomUUID();
    await client.query(
      `insert into organization (id, name, slug)
       values
         ('organization-retired', 'Retired evidence', 'retired-evidence'),
         ('organization-bootstrap', 'Bootstrap', 'bootstrap')`,
    );
    await client.query(
      `insert into hub_configs
         (id, org_id, name, version, source, config, errors, is_current)
       values
         ($1, 'organization-retired', 'hub', 2,
          '{"kind":"admin-seed","userId":"legacy"}',
          '{"environments":[],"triggers":[],"indexes":{"github":["acme/current"]}}',
          null, true),
         ($2, 'organization-retired', 'hub', 1,
          '{"kind":"github-sync","repo":"acme/retired"}',
          '{"environments":[{"name":"retired","kind":"daemon","daemon":"retired-daemon"}],"triggers":[],"indexes":{"github":["acme/retired"]}}',
          null, false)`,
      [activeId, historicalId],
    );
    await client.query(
      `insert into machines (id, org_id, source, status, hub_config_version_id)
       values ($1, 'organization-bootstrap', '{}', 'terminated', $2)`,
      [machineId, activeId],
    );
    await client.close();

    const database = await createDatabase(url);
    await database.close();

    const migrated = await poolQuery<{
      active_configuration_revision_id: string;
      historical_configuration: unknown;
      historical_source_evidence: unknown;
      machine_organization_id: string;
      repositories: number;
      source_kind: string;
    }>(
      url,
      `select project.active_configuration_revision_id::text,
              historical.normalized_configuration as historical_configuration,
              historical.source_evidence as historical_source_evidence,
              (select count(*)::integer from github_repositories) as repositories,
               (select kind from project_configuration_sources
               where project_id = project.id) as source_kind,
              (select org_id from machines where id = '${machineId}') as machine_organization_id
       from projects project
       join project_configuration_revisions historical on historical.id = '${historicalId}'
       where project.organization_id = 'organization-retired'`,
    );
    assert.deepEqual(migrated.rows, [
      {
        active_configuration_revision_id: activeId,
        historical_configuration: {
          environments: [{ daemon: "retired-daemon", kind: "daemon", name: "retired" }],
          triggers: [],
        },
        historical_source_evidence: {
          formattingPreserved: false,
          legacyName: "hub",
          legacyRepositoryNames: ["acme/retired"],
          legacySource: { kind: "github-sync", repo: "acme/retired" },
          legacyVersion: 1,
          rawYamlAvailable: false,
        },
        machine_organization_id: "organization-retired",
        repositories: 0,
        source_kind: "manual",
      },
    ]);
  }, 120_000);

  it("preserves Stripe customer identity while removing the subscription mirror", async () => {
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "billing_customer_identity",
      through: "0040_cultured_punisher",
    });
    await poolQuery(
      url,
      `insert into organization (id, name, slug)
       values ('organization-billing', 'Billing organization', 'billing-organization');
       insert into organization_subscriptions
         (organization_id, stripe_customer_id, stripe_subscription_id, status)
       values ('organization-billing', 'cus_durable', 'sub_retired', 'active')`,
    );

    const database = await createDatabase(url);
    await database.close();

    const customer = await poolQuery<{ organization_id: string; stripe_customer_id: string }>(
      url,
      `select organization_id, stripe_customer_id from organization_billing_customers`,
    );
    assert.deepEqual(customer.rows, [
      { organization_id: "organization-billing", stripe_customer_id: "cus_durable" },
    ]);
    assert.deepEqual(
      (
        await poolQuery<{ subscriptions: string | null }>(
          url,
          `select to_regclass('public.organization_subscriptions')::text as subscriptions`,
        )
      ).rows,
      [{ subscriptions: null }],
    );
  }, 120_000);

  it("migrates an empty database and reruns as a no-op", async () => {
    const url = databaseUrl(postgres, "fresh");
    const database = await createDatabase(url);
    await database.close();
    const before = await historicalShape(url);

    const rerun = await createDatabase(url);
    await rerun.close();

    assert.deepEqual(await historicalShape(url), before);
  });

  it("opens an existing database without requiring access to the maintenance database", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const databaseName = `existing_${suffix}`;
    const username = `runtime_${suffix}`;
    const password = randomUUID();
    const adminUrl = postgres.getConnectionUri();

    await poolQuery(
      adminUrl,
      `create role ${quoteIdentifier(username)} login password ${quoteLiteral(password)}`,
    );
    await poolQuery(
      adminUrl,
      `create database ${quoteIdentifier(databaseName)} owner ${quoteIdentifier(username)}`,
    );
    await poolQuery(adminUrl, "revoke connect on database postgres from public");

    try {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      url.pathname = `/${databaseName}`;
      const bundle = await postgresDatabaseRuntime(url.toString());
      try {
        const result = await bundle.runtime.query<{ database: string }>(
          "select current_database() as database",
        );
        assert.equal(result.rows[0]?.database, databaseName);
      } finally {
        await bundle.runtime.close();
      }
    } finally {
      await poolQuery(adminUrl, "grant connect on database postgres to public");
    }
  });

  it("keeps a pending enrollment token usable before the first daemon connects", async () => {
    const fixture = await createPendingEnrollmentDatabase(postgres);
    const database = await createDatabase(fixture.url);
    try {
      const enrolled = await database.enrollDaemon({
        daemonId: randomUUID(),
        idempotencyKey: randomUUID(),
        tokenVerifier: createHash("sha256").update(fixture.token).digest("base64url"),
        serverId: "phase-one-server",
        daemonPublicKey: "phase-one-public-key",
        credentialVerifier: "phase-one-credential",
        permissions: ["hub.execute"],
        now: new Date(),
      });
      assert.ok(enrolled !== undefined);
      assert.deepEqual((await historicalShape(fixture.url)).organizationIds, ["org_1"]);
    } finally {
      await database.close();
    }
  });

  it("stops before adding Phase 1 constraints when identity data is unsafe", async () => {
    const failures = await rejectedPhaseOneFixtures(postgres);

    assert.match(failures.duplicateMembership, /duplicate organization memberships exist/);
    assert.match(failures.duplicateInvitation, /duplicate normalized pending invitations exist/);
    assert.match(
      failures.memberInvitationCollision,
      /pending invitation exists for current organization member/,
    );
    assert.match(failures.invalidMemberRole, /unknown or multi-valued member role exists/);
    assert.match(failures.invalidInvitation, /unknown or missing invitation role exists/);
    assert.match(failures.invalidInvitationStatus, /unknown invitation status exists/);
  });

  it("activates and rolls back immutable deployments atomically in PostgreSQL", async () => {
    const url = databaseUrl(postgres, "deployment_lifecycle");
    const database = await createDatabase(url);
    try {
      const [project, foreignProject] = await createProjectFixtures(database, url);
      const first = await database.insertProjectConfigurationRevision(revision(project.id));
      const second = await database.insertProjectConfigurationRevision(revision(project.id));
      const invalid = await database.insertProjectConfigurationRevision(
        revision(project.id, { formErrors: ["invalid"] }),
      );
      const foreign = await database.insertProjectConfigurationRevision(
        revision(foreignProject.id),
      );
      const connectionId = randomUUID();
      await poolQuery(
        url,
        `insert into github_connections
           (id, organization_id, installation_id, slug, account_id, account_login, account_type, status)
         values ('${connectionId}', 'organization-a', 9101, 'fixture-github', 'account-9101',
                 'fixture', 'Organization', 'active')`,
      );
      const firstRoute = {
        provider: "github" as const,
        connectionId,
        resourceId: null,
        triggerName: "first-trigger",
      };
      const secondRoute = { ...firstRoute, triggerName: "second-trigger" };
      const secondRoutes = [secondRoute, { ...secondRoute, triggerName: "second-trigger-2" }];

      await database.activateProjectConfigurationRevision(project.id, first.id, [firstRoute]);
      const activated = await database.activateProjectConfigurationRevision(
        project.id,
        second.id,
        secondRoutes,
      );
      const accepted = await database.acceptGitHubEvent({
        installationId: 9101,
        repositoryId: 9001,
        deliveryId: "github-duplicate-project-routes",
        source: "github.push",
        payload: {},
        receivedAt: new Date(0),
      });
      assert.equal(accepted.status, "accepted");
      if (accepted.status !== "accepted") return;
      assert.equal(accepted.events.length, 1);
      const rolledBack = await database.rollbackProjectConfiguration(project.id, first.id, [
        firstRoute,
      ]);
      const replayed = await database.acceptGitHubEvent({
        installationId: 9101,
        repositoryId: 9001,
        deliveryId: "github-duplicate-project-routes",
        source: "github.push",
        payload: {},
        receivedAt: new Date(0),
      });

      assert.equal(activated.id, second.id);
      assert.equal(rolledBack.id, first.id);
      assert.equal(replayed.status, "accepted");
      if (replayed.status !== "accepted") return;
      assert.equal(replayed.events[0]?.configurationRevisionId, second.id);
      assert.deepEqual(
        (
          await poolQuery<{ configuration_revision_id: string; trigger_name: string }>(
            url,
            `select configuration_revision_id, trigger_name
             from project_trigger_routes where project_id = '${project.id}'`,
          )
        ).rows.sort((left, right) => left.trigger_name.localeCompare(right.trigger_name)),
        [{ configuration_revision_id: first.id, trigger_name: "first-trigger" }],
      );
      await assert.rejects(
        database.activateProjectConfigurationRevision(project.id, invalid.id),
        /invalid configuration revision/,
      );
      await assert.rejects(
        database.activateProjectConfigurationRevision(project.id, foreign.id),
        /configuration revision not found/,
      );
    } finally {
      await database.close();
    }
  });

  it("claims a concurrent provider receipt without surfacing a unique-index failure", async () => {
    const url = databaseUrl(postgres, "concurrent_provider_receipt");
    const database = await createDatabase(url);
    try {
      const [project] = await createProjectFixtures(database, url);
      const connectionId = randomUUID();
      await poolQuery(
        url,
        `insert into github_connections
           (id, organization_id, installation_id, slug, account_id, account_login, account_type, status)
         values ('${connectionId}', 'organization-a', 9201, 'receipt-github', 'account-9201',
                 'receipt', 'Organization', 'active')`,
      );
      const revisionRecord = await database.insertProjectConfigurationRevision(
        revision(project.id),
      );
      await database.activateProjectConfigurationRevision(project.id, revisionRecord.id, [
        { provider: "github", connectionId, resourceId: null, triggerName: "receipt-trigger" },
      ]);
      const input = {
        installationId: 9201,
        repositoryId: 9202,
        deliveryId: "concurrent-provider-receipt",
        signatureHash: "concurrent-provider-signature",
        source: "github.push",
        payload: {},
        receivedAt: new Date(0),
      };

      const results = await Promise.all([
        database.acceptGitHubEvent(input),
        database.acceptGitHubEvent(input),
      ]);

      assert.deepEqual(results.map((result) => result.status).sort(), ["accepted", "accepted"]);
      assert.deepEqual(
        results.map((result) =>
          result.status === "accepted" ? result.events[0]?.configurationRevisionId : undefined,
        ),
        [revisionRecord.id, revisionRecord.id],
      );
    } finally {
      await database.close();
    }
  });

  it("rebuilds runtime routes when switching a project to manual authority", async () => {
    const url = databaseUrl(postgres, "manual_authority_routes");
    const database = await createDatabase(url);
    try {
      const [project] = await createProjectFixtures(database, url);
      await seedTestDaemon(url, "organization-a");
      const connectionId = randomUUID();
      await poolQuery(
        url,
        `insert into github_connections
           (id, organization_id, installation_id, slug, account_id, account_login, account_type, status)
         values ('${connectionId}', 'organization-a', 9251, 'manual-authority-github', 'account-9251',
                 'manual-authority', 'Organization', 'active')`,
      );
      const store = new ProjectConfigurationStore(database, project.id);
      const configuration = {
        environments: [{ name: "runner", kind: "daemon", daemon: "daemon-10000000", cwd: "/repo" }],
        triggers: [
          {
            name: "github-trigger",
            on: "github.push",
            max_runtime: "2h",
            filters: { from_users: ["user-1"] },
            steps: [
              {
                id: "push-step",
                environment: "runner",
                max_runtime: "1h",
                idle_timeout: "5m",
                agent: { provider: "test", mode: "default" },
                prompt: [{ text: "Handle the push" }],
              },
            ],
          },
        ],
      };
      const initial = await store.insertManualBundleRevision({
        files: configurationBundleFixture(dump(configuration)),
        userId: "project-user",
      });
      await store.activate(initial.id);

      const switched = await store.switchToManual("project-user");
      const accepted = await database.acceptGitHubEvent({
        installationId: 9251,
        repositoryId: 9252,
        deliveryId: "manual-authority-route",
        source: "github.push",
        payload: {},
        receivedAt: new Date(0),
      });

      assert.equal(switched.revision.sourceKind, "manual");
      assert.equal(accepted.status, "accepted");
      if (accepted.status !== "accepted") return;
      assert.equal(accepted.events[0]?.projectId, project.id);
    } finally {
      await database.close();
    }
  }, 120_000);

  it("preserves authored prompt partials when switching a GitHub-managed project to manual", async () => {
    const url = databaseUrl(postgres, "manual_authority_partials");
    const database = await createDatabase(url);
    try {
      const [project] = await createProjectFixtures(database, url);
      await seedTestDaemon(url, "organization-a");
      const store = new ProjectConfigurationStore(database, project.id);
      const rawConfiguration = {
        environments: [{ name: "runner", kind: "daemon", daemon: "daemon-10000000", cwd: "/repo" }],
        triggers: [
          {
            name: "triage",
            on: "manual.run",
            max_runtime: "1h",
            steps: [
              {
                id: "work",
                environment: "runner",
                max_runtime: "10m",
                idle_timeout: "1m",
                agent: { provider: "test", mode: "default" },
                prompt: [{ include: "partials/triage.md" }],
              },
            ],
          },
        ],
      };
      const partialContent = "Triage the request before labeling it.";
      const files = [
        ...configurationBundleFixture(dump(rawConfiguration)),
        { path: ".paseo/workflows/partials/triage.md", content: partialContent },
      ];
      const githubRevision = await store.insertGitHubBundleRevision({
        files,
        githubConnectionId: "github-connection-1",
        githubRepositoryId: 9251,
        githubRepositoryFullName: "acme/repo",
        githubDefaultBranch: "main",
        commitSha: "sha-with-partials",
        webhookDeliveryId: null,
      });
      await store.activate(githubRevision.id);

      const switched = await store.switchToManual("project-user");
      const persisted = await database.findActiveProjectConfiguration(project.id);

      const expectedFiles = files.toSorted((a, b) => a.path.localeCompare(b.path));
      assert.deepEqual(revisionBundleFiles(switched.revision), expectedFiles);
      assert.deepEqual(
        persisted === undefined ? undefined : revisionBundleFiles(persisted),
        expectedFiles,
      );
    } finally {
      await database.close();
    }
  }, 120_000);

  it("claims concurrent manual receipts without unique-index failures", async () => {
    const url = databaseUrl(postgres, "concurrent_manual_receipts");
    const database = await createDatabase(url);
    try {
      const [project] = await createProjectFixtures(database, url);
      const revisionRecord = await database.insertProjectConfigurationRevision(
        revision(project.id),
      );
      await database.activateProjectConfigurationRevision(project.id, revisionRecord.id);
      const manualInput = {
        organizationId: "organization-a",
        projectId: project.id,
        deliveryId: "concurrent-manual-receipt",
        signatureHash: "concurrent-manual-signature",
        source: "manual.run",
        payload: {},
        receivedAt: new Date(0),
      };
      const manualResults = await Promise.all([
        database.persistManualEvent(manualInput),
        database.persistManualEvent(manualInput),
      ]);
      assert.deepEqual(manualResults.map((result) => result.status).sort(), [
        "accepted",
        "accepted",
      ]);
    } finally {
      await database.close();
    }
  }, 120_000);

  it("queues every existing installation when upgrading repository discovery", async () => {
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "installation_repository_sync",
      through: "0048_execution_authority",
    });
    const connectionId = randomUUID();
    await poolQuery(url, `insert into organization (id, name, slug) values ('org', 'Org', 'org')`);
    await poolQuery(
      url,
      `insert into github_connections (id, provider_application_id, organization_id, installation_id, slug, account_id, account_login, account_type, status) values ($1, '42', 'org', 42, 'acme', '1', 'acme', 'Organization', 'active')`,
      [connectionId],
    );
    await poolQuery(
      url,
      `insert into github_connections (provider_application_id, organization_id, installation_id, slug, account_id, account_login, account_type, status) values ('42', 'org', 43, 'no-receipt', '2', 'no-receipt', 'Organization', 'active')`,
    );
    for (const [deliveryId, receivedAt] of [
      ["old", "2026-01-01"],
      ["latest", "2026-01-02"],
    ]) {
      await poolQuery(
        url,
        `insert into provider_event_receipts (organization_id, provider, connection_id, delivery_id, signature_hash, source, payload, received_at, dropped_reason) values ('org', 'github', $1, $2, $2, 'github.installation', '{}', $3, 'github_lifecycle')`,
        [connectionId, deliveryId, receivedAt],
      );
    }
    await poolQuery(
      url,
      `insert into runtime_provider_activation (provider, provider_application_id, configuration_version) values ('github', '42', 0)`,
    );
    const database = await createDatabase(url);
    try {
      const pending = await database.pendingGitHubInstallationSyncs(GITHUB_OWNER);
      assert.deepEqual(
        pending.map((work) => work.installationId).sort((a, b) => a - b),
        [42, 43],
      );
      for (const work of pending) {
        await database.applyGitHubInstallationSync(GITHUB_OWNER, work, {
          status: "present",
          identity: {
            accountId: "1",
            accountLogin: "acme",
            accountType: "Organization",
            status: "active",
          },
          repositories: [
            {
              repositoryId: work.installationId + 100,
              fullName: `acme/repo-${work.installationId}`,
              defaultBranch: "main",
            },
          ],
        });
      }
      assert.equal((await database.listGitHubRepositories("org")).length, 2);
      assert.deepEqual(await database.pendingGitHubInstallationSyncs(GITHUB_OWNER), []);
      assert.equal((await poolQuery(url, `select * from provider_event_receipts`)).rows.length, 2);
    } finally {
      await database.close();
    }
  }, 120_000);

  it("claims concurrent lifecycle receipts without unique-index failures", async () => {
    const url = databaseUrl(postgres, "concurrent_lifecycle_receipts");
    const database = await createDatabase(url);
    try {
      await createProjectFixtures(database, url);
      const connectionId = randomUUID();
      await poolQuery(
        url,
        `insert into github_connections
           (id, organization_id, installation_id, slug, account_id, account_login, account_type, status)
         values ('${connectionId}', 'organization-a', 9261, 'lifecycle-github', 'account-9261',
                 'lifecycle', 'Organization', 'active')`,
      );
      const lifecycleInput = {
        providerApplicationId: "42",
        installationId: 9261,
        deliveryId: "concurrent-lifecycle-receipt",
        signatureHash: "concurrent-lifecycle-signature",
        source: "github.installation",
        payload: {},
        receivedAt: new Date(0),
      };
      const lifecycleResults = await Promise.all([
        database.claimGitHubLifecycleReceipt(lifecycleInput),
        database.claimGitHubLifecycleReceipt(lifecycleInput),
      ]);
      assert.deepEqual(lifecycleResults.map((result) => result.status).sort(), [
        "claimed",
        "duplicate",
      ]);
    } finally {
      await database.close();
    }
  }, 120_000);

  it("removes a lifecycle-deleted GitHub connection with its dependent records", async () => {
    const url = databaseUrl(postgres, "lifecycle_connection_removal");
    const database = await createDatabase(url);
    try {
      const [project] = await createProjectFixtures(database, url);
      await poolQuery(
        url,
        `insert into runtime_provider_activation (provider, provider_application_id, configuration_version) values ('github', '42', 0)`,
      );
      const connectionId = randomUUID();
      await poolQuery(
        url,
        `insert into github_connections
           (id, provider_application_id, organization_id, installation_id, slug, account_id, account_login, account_type, status)
         values ('${connectionId}', '42', 'organization-a', 9271, 'lifecycle-removal-github', 'account-9271',
                 'lifecycle-removal', 'Organization', 'active');
         update project_configuration_sources
         set kind = 'github', github_connection_id = '${connectionId}', github_repository_id = 9272,
             github_repository_full_name = 'acme/lifecycle-removal', github_default_branch = 'main'
         where project_id = '${project.id}';
         insert into configuration_sync_attempts
           (organization_id, project_id, github_connection_id, github_repository_id, outcome, evidence)
         values ('organization-a', '${project.id}', '${connectionId}', 9272, 'applied', '{}');`,
      );
      const routeRevision = await database.insertProjectConfigurationRevision({
        projectId: project.id,
        sourceKind: "manual",
        sourceEvidence: { kind: "lifecycle-route-test" },
        normalizedConfiguration: { environments: [], triggers: [] },
        contentHash: randomUUID(),
      });
      await database.activateProjectConfigurationRevision(project.id, routeRevision.id, [
        {
          provider: "github",
          connectionId,
          resourceId: "9272",
          triggerName: "lifecycle-removal-route",
        },
      ]);

      const claim = await database.claimGitHubLifecycleReceipt({
        providerApplicationId: "42",
        installationId: 9271,
        deliveryId: "lifecycle-removal",
        signatureHash: "lifecycle-removal-signature",
        source: "github.installation",
        payload: {},
        receivedAt: new Date(0),
      });
      assert.equal(claim.status, "claimed");
      if (claim.status !== "claimed") return;

      await database.applyGitHubInstallationSync(GITHUB_OWNER, claim, {
        status: "absent",
        removeBinding: true,
      });

      const state = await poolQuery<{
        connections: number;
        source_kind: string;
        source_connection: string | null;
        sync_organization: string;
        sync_connection: string | null;
        routes: number;
      }>(
        url,
        `select
           (select count(*)::integer from github_connections where id = '${connectionId}') as connections,
           (select kind from project_configuration_sources where project_id = '${project.id}') as source_kind,
           (select github_connection_id::text from project_configuration_sources where project_id = '${project.id}') as source_connection,
           (select organization_id from configuration_sync_attempts where project_id = '${project.id}') as sync_organization,
           (select github_connection_id::text from configuration_sync_attempts where project_id = '${project.id}') as sync_connection,
           (select count(*)::integer from project_trigger_routes where project_id = '${project.id}') as routes`,
      );
      assert.deepEqual(state.rows[0], {
        connections: 0,
        source_kind: "manual",
        source_connection: null,
        sync_organization: "organization-a",
        sync_connection: null,
        routes: 0,
      });
    } finally {
      await database.close();
    }
  }, 120_000);

  it("exposes an unrouted provider receipt through the organization activity read model", async () => {
    const url = databaseUrl(postgres, "unrouted_receipt_activity");
    const database = await createDatabase(url);
    try {
      await createProjectFixtures(database, url);
      const connectionId = randomUUID();
      await poolQuery(
        url,
        `insert into github_connections
           (id, organization_id, installation_id, slug, account_id, account_login, account_type, status)
         values ('${connectionId}', 'organization-a', 9301, 'activity-github', 'account-9301',
                 'activity', 'Organization', 'active')`,
      );
      const result = await database.acceptGitHubEvent({
        installationId: 9301,
        repositoryId: 9302,
        deliveryId: "unrouted-activity-receipt",
        signatureHash: "unrouted-activity-signature",
        source: "github.push",
        payload: {},
        receivedAt: new Date(0),
      });

      assert.equal(result.status, "dropped");
      const receiptId = result.receiptId;
      assert.equal(
        (await database.listDroppedEventPage("organization-a", { limit: 15 })).records.some(
          (event) => event.id === receiptId && event.reason === "no_project_route",
        ),
        true,
      );
    } finally {
      await database.close();
    }
  });

  it("preserves rollback lineage across concurrent deployment activation", async () => {
    const url = databaseUrl(postgres, "concurrent_deployments");
    const database = await createDatabase(url);
    try {
      const [project] = await createProjectFixtures(database, url);
      const first = await database.insertProjectConfigurationRevision(revision(project.id));
      const second = await database.insertProjectConfigurationRevision(revision(project.id));
      const third = await database.insertProjectConfigurationRevision(revision(project.id));
      await database.activateProjectConfigurationRevision(project.id, first.id);

      await Promise.all([
        database.activateProjectConfigurationRevision(project.id, second.id),
        database.activateProjectConfigurationRevision(project.id, third.id),
      ]);

      const current = await database.findActiveProjectConfiguration(project.id);
      assert.ok(current?.id === second.id || current?.id === third.id);
      const target = await database.findProjectConfigurationRollbackTarget(project.id);
      assert.ok(target !== undefined);
      const rolledBack = await database.rollbackProjectConfiguration(project.id, target.id, []);
      assert.equal(rolledBack.version, current.version - 1);
    } finally {
      await database.close();
    }
  });

  it("preserves rollback lineage when activation of the current deployment is retried", async () => {
    const url = databaseUrl(postgres, "repeated_deployment_activation");
    const database = await createDatabase(url);
    try {
      const [project] = await createProjectFixtures(database, url);
      const first = await database.insertProjectConfigurationRevision(revision(project.id));
      const second = await database.insertProjectConfigurationRevision(revision(project.id));
      await database.activateProjectConfigurationRevision(project.id, first.id);

      const concurrent = await Promise.all([
        database.activateProjectConfigurationRevision(project.id, second.id),
        database.activateProjectConfigurationRevision(project.id, second.id),
      ]);
      const retried = await database.activateProjectConfigurationRevision(project.id, second.id);
      const rolledBack = await database.rollbackProjectConfiguration(project.id, first.id, []);

      assert.deepEqual(
        [...concurrent, retried].map(({ id }) => id),
        Array(3).fill(second.id),
      );
      assert.equal(rolledBack.id, first.id);
    } finally {
      await database.close();
    }
  });

  it("atomically explodes mixed project workflows and remains idempotent across concurrent startup", async () => {
    const url = databaseUrl(postgres, "organization_trigger_startup_migration");
    const database = await createDatabase(url);
    try {
      const [project] = await createProjectFixtures(database, url);
      await seedTestDaemon(url, "organization-a");
      const slackConnectionId = "11111111-1111-4111-8111-111111111191";
      await poolQuery(
        url,
        `insert into slack_connections
           (id, organization_id, team_id, slug, team_name, bot_user_id, bot_access_token, scopes)
         values ($1, 'organization-a', 'startup-team', 'startup-slack', 'Startup Slack',
                 'startup-bot', 'startup-token', '[]'::jsonb)`,
        [slackConnectionId],
      );
      const configuration = {
        environments: [{ name: "runner", kind: "daemon", daemon: "daemon-10000000", cwd: "/repo" }],
        triggers: [
          {
            name: "single",
            on: "slack.mention",
            max_runtime: "2h",
            filters: { from_users: ["U1"] },
            steps: [
              {
                id: "work",
                environment: "runner",
                max_runtime: "1h",
                idle_timeout: "5m",
                agent: { provider: "test" },
                prompt: [{ text: "Work" }],
              },
            ],
          },
          {
            name: "multi",
            on: "manual.run",
            max_runtime: "2h",
            steps: [
              {
                id: "classify",
                environment: "runner",
                max_runtime: "5m",
                idle_timeout: "1m",
                agent: { provider: "test" },
                prompt: [{ text: "Classify" }],
              },
              {
                id: "work",
                environment: "runner",
                max_runtime: "1h",
                idle_timeout: "5m",
                agent: { provider: "test" },
                prompt: [{ text: "Work" }],
              },
            ],
          },
        ],
      };
      const store = new ProjectConfigurationStore(database, project.id);
      const configurationRevision = await store.insertManualBundleRevision({
        files: configurationBundleFixture(dump(configuration)),
        userId: "project-user",
      });
      await store.activate(configurationRevision.id);

      await Promise.all([
        migrateLegacyProjectTriggers(database),
        migrateLegacyProjectTriggers(database),
      ]);
      const triggers = await database.listOrganizationTriggers("organization-a");
      assert.deepEqual(
        triggers.map(({ name, format }) => ({ name, format })),
        [
          { name: "multi", format: "legacy_multistep" },
          { name: "single", format: "single_run" },
        ],
      );
      assert.equal((await database.listPendingProjectTriggerMigrations()).length, 0);
      assert.deepEqual(
        (
          await poolQuery<{
            connection_id: string;
            configured_event_name: string;
            resource_id: string | null;
          }>(
            url,
            `select connection_id::text, configured_event_name, resource_id
             from organization_trigger_routes`,
          )
        ).rows,
        [
          {
            connection_id: slackConnectionId,
            configured_event_name: "slack.mention",
            resource_id: null,
          },
        ],
      );
      assert.equal(
        (
          await poolQuery<{ count: number }>(
            url,
            `select count(*)::integer as count from organization_trigger_revisions`,
          )
        ).rows[0]?.count,
        2,
      );
      const single = triggers.find(({ name }) => name === "single")!;
      const multi = triggers.find(({ name }) => name === "multi")!;
      assert.notEqual(single.runtimeProjectId, project.id);
      assert.notEqual(multi.runtimeProjectId, project.id);
      assert.notEqual(single.runtimeProjectId, multi.runtimeProjectId);
      assert.equal((await database.listProjectsForOrganization("organization-a")).length, 0);
      const accepted = await database.acceptSlackEvent({
        teamId: "startup-team",
        deliveryId: "organization-trigger-adapter-route",
        source: "slack.mention",
        payload: {},
        receivedAt: new Date(0),
      });
      assert.equal(accepted.status, "accepted");
      if (accepted.status === "accepted") {
        assert.equal(accepted.events[0]?.projectId, single.runtimeProjectId);
      }
    } finally {
      await database.close();
    }
  }, 120_000);

  it("repairs implicit provider routes lost by the project trigger migration", async () => {
    const url = await createHistoricalBaseline({
      postgres,
      prefix: "restore_implicit_trigger_routes",
      through: "0044_charming_clint_barton",
    });
    await poolQuery(
      url,
      `insert into organization (id, name, slug)
         values ('route-repair-org', 'Route repair', 'route-repair');
       insert into slack_connections
         (id, organization_id, team_id, slug, team_name, bot_user_id, bot_access_token, scopes)
         values ('10000000-0000-4000-8000-000000000001', 'route-repair-org',
                 'route-repair-team', 'route-repair-slack', 'Route repair Slack',
                 'route-repair-bot', 'test-token', '[]'::jsonb);
       insert into discord_connections
         (id, organization_id, guild_id, slug, guild_name)
         values ('10000000-0000-4000-8000-000000000002', 'route-repair-org',
                 'route-repair-guild', 'route-repair-discord', 'Route repair Discord');
       insert into projects (id, organization_id, name, slug) values
         ('20000000-0000-4000-8000-000000000001', 'route-repair-org',
          'Slack runtime', 'route-repair-slack-runtime'),
         ('20000000-0000-4000-8000-000000000002', 'route-repair-org',
          'Discord runtime', 'route-repair-discord-runtime');
       insert into project_configuration_revisions
         (id, project_id, organization_id, version, source_kind, source_evidence,
          normalized_configuration, content_hash, validated_at) values
         ('30000000-0000-4000-8000-000000000001',
          '20000000-0000-4000-8000-000000000001', 'route-repair-org', 1, 'manual', '{}',
          '{"environments":[],"triggers":[{"name":"slack","on":"slack.mention"}]}',
          'slack-runtime', now()),
         ('30000000-0000-4000-8000-000000000002',
          '20000000-0000-4000-8000-000000000002', 'route-repair-org', 1, 'manual', '{}',
          '{"environments":[],"triggers":[{"name":"discord","on":"discord.mention"}]}',
          'discord-runtime', now());
       update projects set active_configuration_revision_id =
         case id
           when '20000000-0000-4000-8000-000000000001'
             then '30000000-0000-4000-8000-000000000001'::uuid
           else '30000000-0000-4000-8000-000000000002'::uuid
         end
         where organization_id = 'route-repair-org';
       insert into organization_triggers
         (id, organization_id, name, enabled, format, runtime_project_id) values
         ('40000000-0000-4000-8000-000000000001', 'route-repair-org', 'slack', true,
          'legacy_multistep', '20000000-0000-4000-8000-000000000001'),
         ('40000000-0000-4000-8000-000000000002', 'route-repair-org', 'discord', true,
          'legacy_multistep', '20000000-0000-4000-8000-000000000002');
       insert into organization_trigger_revisions
         (id, trigger_id, organization_id, version, yaml, normalized_configuration,
          content_hash, source_kind, source_evidence) values
         ('50000000-0000-4000-8000-000000000001',
          '40000000-0000-4000-8000-000000000001', 'route-repair-org', 1, 'slack',
          '{"environments":[],"triggers":[{"name":"slack","on":"slack.mention"}]}',
          'slack-trigger', 'project_migration', '{}'),
         ('50000000-0000-4000-8000-000000000002',
          '40000000-0000-4000-8000-000000000002', 'route-repair-org', 1, 'discord',
          '{"environments":[],"triggers":[{"name":"discord","on":"discord.mention"}]}',
          'discord-trigger', 'project_migration', '{}');
       update organization_triggers set active_revision_id =
         case id
           when '40000000-0000-4000-8000-000000000001'
             then '50000000-0000-4000-8000-000000000001'::uuid
           else '50000000-0000-4000-8000-000000000002'::uuid
         end
         where organization_id = 'route-repair-org'`,
    );
    const client = await createPostgresQueryRuntime(url);
    try {
      const migration = await readFile(
        join(DRIZZLE_MIGRATIONS, "0045_restore_implicit_trigger_routes.sql"),
        "utf8",
      );
      await applyMigration(client, migration);
      await applyMigration(client, migration);
    } finally {
      await client.close();
    }

    const repaired = await poolQuery<{
      provider: string;
      organization_routes: number;
      project_routes: number;
    }>(
      url,
      `select provider,
              count(*) filter (where route_kind = 'organization')::integer as organization_routes,
              count(*) filter (where route_kind = 'project')::integer as project_routes
       from (
         select provider, 'organization' as route_kind from organization_trigger_routes
         where organization_id = 'route-repair-org'
         union all
         select provider, 'project' from project_trigger_routes
         where organization_id = 'route-repair-org'
       ) routes
       group by provider order by provider`,
    );
    assert.deepEqual(repaired.rows, [
      { provider: "discord", organization_routes: 1, project_routes: 1 },
      { provider: "slack", organization_routes: 1, project_routes: 1 },
    ]);
  }, 120_000);

  it("rolls back every trigger when an atomic project migration fails", async () => {
    const url = databaseUrl(postgres, "organization_trigger_migration_rollback");
    const database = await createDatabase(url);
    try {
      const [project] = await createProjectFixtures(database, url);
      const revisionRecord = await database.insertProjectConfigurationRevision(
        revision(project.id),
      );
      await database.activateProjectConfigurationRevision(project.id, revisionRecord.id);
      const validTrigger = {
        name: "valid",
        format: "single_run" as const,
        enabled: true,
        yaml: "name: valid",
        normalizedConfiguration: { environments: [], triggers: [] },
        contentHash: "valid",
        sourceEvidence: { legacyProjectId: project.id },
      };
      const input: MigrateProjectTriggersInput = {
        projectId: project.id,
        organizationId: project.organizationId,
        configurationRevisionId: revisionRecord.id,
        projectSlug: project.slug,
        triggers: [
          validTrigger,
          // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- verifies the database constraint independently of TypeScript.
          { ...validTrigger, name: "invalid", format: "invalid" as "single_run" },
        ],
      };

      await assert.rejects(database.migrateProjectTriggers(input));
      assert.equal((await database.listOrganizationTriggers("organization-a")).length, 0);
      assert.equal((await database.listPendingProjectTriggerMigrations()).length, 1);
    } finally {
      await database.close();
    }
  }, 120_000);
});

interface RejectedPhaseOneFixtures {
  duplicateMembership: string;
  duplicateInvitation: string;
  memberInvitationCollision: string;
  invalidMemberRole: string;
  invalidInvitation: string;
  invalidInvitationStatus: string;
}

async function rejectedPhaseOneFixtures(
  postgres: StartedPostgreSqlContainer,
): Promise<RejectedPhaseOneFixtures> {
  return {
    duplicateMembership: await rejectedPhaseOneFixture(
      postgres,
      "duplicate_membership",
      async (client) => {
        await seedMigrationIdentity(client);
        await client.query(
          `insert into member (id, organization_id, user_id, role) values
            ('member-one', 'organization-fixture', 'user-fixture', 'owner'),
            ('member-two', 'organization-fixture', 'user-fixture', 'admin')`,
        );
      },
    ),
    duplicateInvitation: await rejectedPhaseOneFixture(
      postgres,
      "duplicate_invitation",
      async (client) => {
        await seedMigrationIdentity(client);
        await client.query(
          `insert into invitation
            (id, organization_id, email, role, status, expires_at, inviter_id) values
            ('invite-one', 'organization-fixture', 'Person@example.com', 'member', 'pending', now() + interval '1 day', 'user-fixture'),
            ('invite-two', 'organization-fixture', 'person@example.com', 'admin', 'pending', now() + interval '1 day', 'user-fixture')`,
        );
      },
    ),
    memberInvitationCollision: await rejectedPhaseOneFixture(
      postgres,
      "member_invitation_collision",
      async (client) => {
        await seedMigrationIdentity(client);
        await client.query(`
          insert into member (id, organization_id, user_id, role)
            values ('member-collision', 'organization-fixture', 'user-fixture', 'member');
          insert into invitation
            (id, organization_id, email, role, status, expires_at, inviter_id)
            values ('invite-collision', 'organization-fixture', 'FIXTURE@example.com',
                    'member', 'pending', now() + interval '1 day', 'user-fixture');
        `);
      },
    ),
    invalidMemberRole: await rejectedPhaseOneFixture(
      postgres,
      "invalid_member_role",
      async (client) => {
        await seedMigrationIdentity(client);
        await client.query(
          `insert into member (id, organization_id, user_id, role)
           values ('member-invalid', 'organization-fixture', 'user-fixture', 'owner,admin')`,
        );
      },
    ),
    invalidInvitation: await rejectedPhaseOneFixture(
      postgres,
      "invalid_invitation",
      async (client) => {
        await seedMigrationIdentity(client);
        await client.query(
          `insert into invitation
            (id, organization_id, email, role, status, expires_at, inviter_id)
           values ('invite-invalid', 'organization-fixture', 'person@example.com', null, 'pending', now() + interval '1 day', 'user-fixture')`,
        );
      },
    ),
    invalidInvitationStatus: await rejectedPhaseOneFixture(
      postgres,
      "invalid_invitation_status",
      async (client) => {
        await seedMigrationIdentity(client);
        await client.query(
          `insert into invitation
            (id, organization_id, email, role, status, expires_at, inviter_id)
           values ('invite-invalid-status', 'organization-fixture', 'person@example.com',
                   'member', 'mystery', now() + interval '1 day', 'user-fixture')`,
        );
      },
    ),
  };
}

async function rejectedPhaseOneFixture(
  postgres: StartedPostgreSqlContainer,
  name: string,
  seed: (client: DatabaseRuntime) => Promise<void>,
): Promise<string> {
  const url = await createHistoricalBaseline({
    postgres,
    prefix: name,
    through: "0000_phase_0_spine",
  });
  const client = await createPostgresQueryRuntime(url);

  try {
    await seed(client);
  } finally {
    await client.close();
  }
  try {
    const migrated = await createDatabase(url);
    await migrated.close();
    throw new Error("unsafe Phase 1 fixture migrated successfully");
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function seedMigrationIdentity(client: DatabaseRuntime): Promise<void> {
  await client.query(`
    insert into organization (id, name, slug)
      values ('organization-fixture', 'Fixture', 'fixture');
    insert into "user" (id, name, email)
      values ('user-fixture', 'Fixture User', 'fixture@example.com');
  `);
}

function revision(projectId: string, validationErrors?: unknown) {
  return {
    projectId,
    sourceKind: "manual" as const,
    sourceEvidence: { kind: "test" },
    normalizedConfiguration: { environments: [], triggers: [] },
    contentHash: randomUUID(),
    ...(validationErrors === undefined ? {} : { validationErrors }),
  };
}

async function seedTestDaemon(url: string, organizationId: string): Promise<void> {
  await poolQuery(
    url,
    `insert into machines (id, org_id, source, status)
       values ('10000000-0000-4000-8000-000000000002', $1,
               '{"kind":"daemon","daemonId":"10000000-0000-4000-8000-000000000001"}', 'alive')`,
    [organizationId],
  );
  await poolQuery(
    url,
    `insert into daemons
       (id, idempotency_key, enrollment_verifier, slug, machine_id, organization_id,
        server_id, daemon_public_key, credential_verifier, scopes, status)
     values
       ('10000000-0000-4000-8000-000000000001', 'runner-idempotency',
        'runner-enrollment-verifier', 'daemon-10000000',
        '10000000-0000-4000-8000-000000000002', $1, 'server-1',
        'public-key', 'credential-verifier', '["hub.execution.*"]', 'active')`,
    [organizationId],
  );
}

async function createProjectFixtures(
  database: Awaited<ReturnType<typeof createDatabase>>,
  url: string,
) {
  await poolQuery(
    url,
    `insert into "user" (id, name, email) values
       ('project-user', 'Project User', 'project@example.test');
     insert into organization (id, name, slug) values
       ('organization-a', 'Organization A', 'organization-a'),
       ('organization-b', 'Organization B', 'organization-b');
     insert into member (id, organization_id, user_id, role) values
       ('member-a', 'organization-a', 'project-user', 'owner'),
       ('member-b', 'organization-b', 'project-user', 'owner');`,
  );
  return Promise.all([
    database.createProject({
      organizationId: "organization-a",
      name: "Project A",
      slug: "project-a",
      createdByUserId: "project-user",
    }),
    database.createProject({
      organizationId: "organization-b",
      name: "Project B",
      slug: "project-b",
      createdByUserId: "project-user",
    }),
  ]);
}

interface LegacyFixture {
  url: string;
  organizationId: string;
  legacyToken: string;
}

async function createLegacyDatabase(
  postgres: StartedPostgreSqlContainer,
  prefix: string,
): Promise<LegacyFixture> {
  const { client, url } = await createLegacySchema(postgres, prefix);
  const organizationId = "organization-legacy";
  const configId = randomUUID();
  const machineId = randomUUID();
  const executionId = randomUUID();
  const daemonId = randomUUID();
  const credentialVerifier = "stable-credential-verifier";
  const legacyToken = "legacy-enrollment-token";
  await client.query(
    `insert into hub_configs
      (id, org_id, name, version, source, config, errors, is_current)
     values ($1, $2, 'hub', 1, $3, $4, null, true)`,
    [
      configId,
      organizationId,
      { kind: "admin-seed", userId: "operator" },
      { environments: [], triggers: [] },
    ],
  );
  await client.query(
    `insert into daemon_enrollment_tokens (id, verifier, expires_at)
     values ($1, $2, now() + interval '1 day')`,
    [randomUUID(), createHash("sha256").update(legacyToken).digest("base64url")],
  );
  await client.query(
    `insert into machines (id, org_id, source, status, hub_config_version_id)
     values ($1, $2, $3, 'alive', $4)`,
    [machineId, organizationId, { kind: "daemon", daemonId }, configId],
  );
  await client.query(
    `insert into daemons
      (id, idempotency_key, enrollment_verifier, slug, machine_id, server_id,
       daemon_public_key, credential_verifier, scopes, status)
     values ($1, 'stable-enrollment', 'stable-enrollment-verifier', 'daemon-legacy', $2,
       'server-legacy', 'public-key', $3, '["hub.execution.*"]', 'active')`,
    [daemonId, machineId, credentialVerifier],
  );
  await client.query(
    `insert into agent_executions
      (id, machine_id, status, trigger_context, output_context, hub_config_version_id,
       completion_token_hash, daemon_id, daemon_agent_id)
     values ($1, $2, 'running', '{}', '{}', $3, 'stable-completion-token', $4, 'agent-legacy')`,
    [executionId, machineId, configId, daemonId],
  );
  await client.query(
    `create table registered_daemons (slug text primary key, connection_options jsonb)`,
  );
  await client.query(
    `create table operator_principals (
       principal_id text primary key,
       organization_id text not null,
       created_at timestamptz not null default now()
     )`,
  );
  await client.query(
    `insert into operator_principals (principal_id, organization_id)
     values ('legacy-operator', $1)`,
    [organizationId],
  );
  await client.close();
  return { url, organizationId, legacyToken };
}

async function createPendingEnrollmentDatabase(postgres: StartedPostgreSqlContainer) {
  const { client, url } = await createLegacySchema(postgres, "pending_enrollment");
  const token = "pending-legacy-enrollment-token";
  await client.query(
    `insert into daemon_enrollment_tokens (id, verifier, expires_at)
     values ($1, $2, now() + interval '1 day')`,
    [randomUUID(), createHash("sha256").update(token).digest("base64url")],
  );
  await client.close();
  return { url, token };
}

async function createLegacySchema(postgres: StartedPostgreSqlContainer, prefix: string) {
  const url = databaseUrl(postgres, prefix);
  const databaseName = new URL(url).pathname.slice(1);
  const admin = await createPostgresQueryRuntime(postgres.getConnectionUri());

  await admin.query(`create database "${databaseName}"`);
  await admin.close();

  const client = await createPostgresQueryRuntime(url);

  await client.query(`
    create table paseo_hub_migrations (
      filename text primary key,
      applied_at timestamp with time zone not null default now()
    )
  `);
  const files = (await readdir(LEGACY_MIGRATIONS)).filter((file) => file.endsWith(".sql")).sort();
  for (const file of files) {
    const migration = await readFile(join(LEGACY_MIGRATIONS, file), "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim().length > 0) await client.query(statement);
    }
    await client.query("insert into paseo_hub_migrations (filename) values ($1)", [file]);
  }
  return { client, url };
}

interface HistoricalBaselineOptions {
  postgres: StartedPostgreSqlContainer;
  prefix: string;
  through: string;
}

interface SigningRestoreOptions {
  postgres: StartedPostgreSqlContainer;
  originalUrl: string;
  keys: OrganizationApiKeys;
  signerId: string;
  secret: string;
  settings: ReturnType<typeof readWebhookSigningSettings>;
}

function githubClaim(secret: string, body: Uint8Array) {
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  const claim = readSignatureClaim(
    { profile: "github_sha256", header: null, prefix: null },
    new Headers({ "x-hub-signature-256": `sha256=${signature}` }),
    new Date(),
  );
  assert.ok(claim);
  return claim;
}

async function assertSigningRestore(options: SigningRestoreOptions): Promise<void> {
  const { postgres, originalUrl, keys, signerId, secret, settings } = options;
  const restoredName = "restored_signing_" + randomUUID().replaceAll("-", "");
  const username = postgres.getUsername();
  const created = await postgres.exec(["createdb", "-U", username, restoredName]);
  assert.equal(created.exitCode, 0);
  const restored = await postgres.exec([
    "sh",
    "-ec",
    'set -o pipefail; pg_dump -U "$1" --no-owner "$2" | psql -X -q -v ON_ERROR_STOP=1 -U "$1" "$3"',
    "restore",
    username,
    new URL(originalUrl).pathname.slice(1),
    restoredName,
  ]);
  assert.equal(restored.exitCode, 0);
  const restoredUrl = new URL(originalUrl);
  restoredUrl.pathname = "/" + restoredName;
  const { runtime, locks } = await postgresDatabaseRuntime(restoredUrl.toString());
  try {
    await runtime.migrate();
    const body = Buffer.from('{"message":"restore check"}');
    const signature = githubClaim(secret, body);
    const rehydrated = new OrganizationApiKeys(runtime, locks, settings);
    await rehydrated.signing.checkReadiness();
    assert.deepEqual(
      await rehydrated.signing.verify(signerId, signature, body),
      await keys.signing.verify(signerId, signature, body),
    );
    const missing = new OrganizationApiKeys(runtime, locks, {
      ...settings,
      keyring: new Map(),
      activeKeyId: undefined,
    });
    await assert.rejects(missing.signing.checkReadiness(), /authentication_unavailable/u);
    assert.equal(missing.signing.availability(), "unavailable");
  } finally {
    await runtime.close();
  }
}

async function createHistoricalBaseline(options: HistoricalBaselineOptions): Promise<string> {
  const baseline = await createLegacySchema(options.postgres, options.prefix);
  await baseline.client.close();
  await applyHistoricalMigrations(baseline.url, options.through);
  return baseline.url;
}

async function readMigrationJournal() {
  return migrationJournalSchema.parse(
    JSON.parse(await readFile(join(DRIZZLE_MIGRATIONS, "meta/_journal.json"), "utf8")),
  );
}

async function migrationHash(tag: string): Promise<string> {
  const sql = await readFile(join(DRIZZLE_MIGRATIONS, `${tag}.sql`));
  return createHash("sha256").update(sql).digest("hex");
}

async function applyHistoricalMigrations(url: string, through: string): Promise<void> {
  const journal = await readMigrationJournal();
  const migrations: typeof journal.entries = [];
  for (const entry of journal.entries) {
    migrations.push(entry);
    if (entry.tag === through) break;
  }
  if (migrations.at(-1)?.tag !== through) {
    throw new Error(`historical migration is absent from the journal: ${through}`);
  }

  const client = await createPostgresQueryRuntime(url);

  try {
    await client.query("create schema if not exists drizzle");
    await client.query(`
      create table if not exists drizzle.__drizzle_migrations (
        id serial primary key,
        hash text not null,
        created_at bigint
      )
    `);
    await client.transaction(async (transaction) => {
      for (const entry of migrations) {
        const migration = await readFile(join(DRIZZLE_MIGRATIONS, `${entry.tag}.sql`), "utf8");
        await applyMigration(transaction, migration);
        const hash = createHash("sha256").update(migration).digest("hex");
        await transaction.query(
          `insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)`,
          [hash, entry.when],
        );
      }
    });
  } finally {
    await client.close();
  }
}

async function applyMigration(client: QueryHandle, migration: string): Promise<void> {
  for (const statement of migration.split("--> statement-breakpoint")) {
    if (statement.trim().length > 0) await client.query(statement);
  }
}

async function durableSnapshot(url: string) {
  const client = await createPostgresQueryRuntime(url);

  try {
    const relation = await client.query<{ legacy: boolean }>(
      `select to_regclass('public.hub_configs') is not null as legacy`,
    );
    const configurationTable = relation.rows[0]?.legacy
      ? "hub_configs"
      : "project_configuration_revisions";
    const rows = await client.query<DurableSnapshot>(`
      select
        (select count(*)::integer from machines) as machines,
        (select count(*)::integer from ${configurationTable}) as configs,
        (select count(*)::integer from daemons) as daemons,
        (select count(*)::integer from daemon_enrollment_tokens) as enrollment_tokens,
        (select id::text from machines limit 1) as machine_id,
        (select id::text from ${configurationTable} limit 1) as config_id,
        (select id::text from daemons limit 1) as daemon_id,
        (select credential_verifier from daemons limit 1) as credential_verifier,
        (select verifier from daemon_enrollment_tokens limit 1) as enrollment_verifier,
        (select consumed_at from daemon_enrollment_tokens limit 1) as enrollment_consumed_at
    `);
    const row = rows.rows[0];
    if (row === undefined) throw new Error("durable snapshot returned no row");
    return row;
  } finally {
    await client.close();
  }
}

interface DurableSnapshot extends QueryRow {
  machines: number;
  configs: number;
  daemons: number;
  enrollment_tokens: number;
  machine_id: string;
  config_id: string;
  daemon_id: string;
  credential_verifier: string;
  enrollment_verifier: string;
  enrollment_consumed_at: Date | null;
}

async function historicalShape(url: string) {
  const client = await createPostgresQueryRuntime(url);

  try {
    const shape = await client.query<{
      auth_tables: number;
      drizzle_migrations: number;
      legacy_artifacts: string | null;
      legacy_operator_principals: string | null;
      bootstrap_organization_id: string | null;
      legacy_journal_entries: number;
      pending_executions_without_legacy_deadline: number;
      unowned_enrollment_tokens: number;
      daemon_invariant_checks: number;
      enrollment_organization_nullable: string;
      idle_deadline_nullable: string;
    }>(`
      select
        (select count(*)::integer from information_schema.tables
         where table_schema = 'public'
           and table_name in ('user', 'session', 'account', 'verification', 'organization', 'member', 'invitation')) as auth_tables,
        (select count(*)::integer from drizzle.__drizzle_migrations) as drizzle_migrations,
        to_regclass('public.registered_daemons')::text as legacy_artifacts,
        to_regclass('public.operator_principals')::text as legacy_operator_principals,
        (select organization_id from instance_bootstrap where id = 'default') as bootstrap_organization_id,
        (select count(*)::integer from paseo_hub_migrations) as legacy_journal_entries,
        (select count(*)::integer from agent_executions
         where status in ('spawning', 'running')
           and deadline_at is distinct from started_at + interval '30 minutes') as pending_executions_without_legacy_deadline,
        (select count(*)::integer from daemon_enrollment_tokens
         where organization_id is null) as unowned_enrollment_tokens,
        (select count(*)::integer from pg_constraint
         where conrelid = 'daemons'::regclass
           and conname in ('daemons_status_check', 'daemons_presence_check')) as daemon_invariant_checks,
        (select is_nullable from information_schema.columns
         where table_schema = 'public'
           and table_name = 'daemon_enrollment_tokens'
           and column_name = 'organization_id') as enrollment_organization_nullable,
        (select is_nullable from information_schema.columns
         where table_schema = 'public'
           and table_name = 'agent_executions'
           and column_name = 'idle_deadline_at') as idle_deadline_nullable
    `);
    const organizations = await client.query<{ id: string }>(
      `select id from organization order by id`,
    );
    const row = shape.rows[0]!;
    return {
      authTables: row.auth_tables,
      drizzleMigrations: row.drizzle_migrations,
      legacyArtifacts: row.legacy_artifacts,
      legacyOperatorPrincipals: row.legacy_operator_principals,
      bootstrapOrganizationId: row.bootstrap_organization_id,
      legacyJournalEntries: row.legacy_journal_entries,
      organizationIds: organizations.rows.map(({ id }) => id),
      daemonInvariantChecks: row.daemon_invariant_checks,
      enrollmentOrganizationNullable: row.enrollment_organization_nullable,
      idleDeadlineNullable: row.idle_deadline_nullable,
      pendingExecutionsWithoutLegacyDeadline: row.pending_executions_without_legacy_deadline,
      unownedEnrollmentTokens: row.unowned_enrollment_tokens,
    };
  } finally {
    await client.close();
  }
}

interface LegacyUpgradeParts {
  database: Awaited<ReturnType<typeof createDatabase>>;
  operations: ReturnType<typeof createHubApplication>["operations"];
  publicApi: ReturnType<typeof createHubApplication>["publicApi"];
  hub: ReturnType<typeof createHubApplication>["hub"];
  apiKey: string;
  legacyToken: string;
}

class LegacyUpgrade {
  private readonly legacyDaemonId = "10000000-0000-4000-8000-000000000099";

  private readonly database: LegacyUpgradeParts["database"];
  private readonly operations: LegacyUpgradeParts["operations"];
  private readonly publicApi: LegacyUpgradeParts["publicApi"];
  private readonly hub: LegacyUpgradeParts["hub"];
  private readonly apiKey: string;
  private readonly legacyToken: string;

  private constructor(parts: LegacyUpgradeParts) {
    this.database = parts.database;
    this.operations = parts.operations;
    this.publicApi = parts.publicApi;
    this.hub = parts.hub;
    this.apiKey = parts.apiKey;
    this.legacyToken = parts.legacyToken;
  }

  static async start(
    database: Awaited<ReturnType<typeof createDatabase>>,
    organizationId: string,
    legacyToken: string,
    url: string,
  ) {
    const apiKey = "paseo_pk_migration_test";
    const apiKeyId = "00000000-0000-4000-8000-0000000000bb";
    const client = await createPostgresQueryRuntime(url);

    try {
      await client.query(
        `insert into organization_api_keys
           (id, organization_id, name, prefix, verifier, scopes)
         values ($1, $2, 'Migration test', 'paseo_pk_migration', 'migration-verifier', $3)`,
        [apiKeyId, organizationId, ["configuration:install", "runs:dispatch", "daemons:enroll"]],
      );
    } finally {
      await client.close();
    }
    const operationAuth: OperationAuthenticator = {
      reauthorize: async () => false,
      async authorize(request: Request, _scope: ApiKeyScope) {
        return request.headers.get("authorization") === `Bearer ${apiKey}`
          ? {
              status: "authorized" as const,
              access: {
                kind: "apiKey" as const,
                credentialId: apiKeyId,
                organizationId,
                scopes: ["configuration:install", "runs:dispatch", "daemons:enroll"] as const,
              },
            }
          : { status: "unauthorized" as const };
      },
    };
    const application = createHubApplication({
      database,
      entitlements: new EntitlementsService(database, { seats: async () => 0 }),
      publicApi: { status: "enabled", authenticator: operationAuth },
    });
    await application.hub.start();
    return new LegacyUpgrade({
      database,
      operations: application.operations,
      publicApi: application.publicApi,
      hub: application.hub,
      apiKey,
      legacyToken,
    });
  }

  async issueEnrollmentToken(): Promise<number> {
    return (
      await this.publicApi.handleOperation(
        "issueEnrollmentToken",
        this.request("/api/v1/daemons/enrollment-tokens", { method: "POST" }),
      )
    ).status;
  }

  async enrollLegacyDaemon(): Promise<number> {
    const response = await this.operations.handleDaemonEnrollment(
      new Request("http://upgrade.test/api/daemons/enroll", {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.legacyToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          daemonId: this.legacyDaemonId,
          idempotencyKey: "legacy-upgrade-proof",
          serverId: "legacy-server",
          daemonPublicKey: "legacy-public-key",
          credentialVerifier: "legacy-credential",
        }),
      }),
    );
    return response.status;
  }

  async installConfiguration(): Promise<number> {
    const response = await this.publicApi.handleOperation(
      "installConfiguration",
      this.request("/api/v1/configurations/install", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectSlug: "default",
          files: [
            {
              path: ".paseo/hub.yml",
              content: `environments:\n  production:\n    kind: daemon\n    daemon: daemon-${this.legacyDaemonId.slice(0, 8)}\n    cwd: /repo\nagents: {}`,
            },
            {
              path: ".paseo/workflows/noop.yml",
              content:
                "name: noop\non: manual.run\nmax_runtime: 1h\nsteps:\n  - id: work\n    environment: production\n    max_runtime: 10m\n    idle_timeout: 1m\n    agent: { provider: test }\n    prompt: [{ text: noop }]",
            },
          ],
        }),
      }),
    );
    return response.status;
  }

  async runManualTrigger(): Promise<{ status: number; body: unknown }> {
    const response = await this.publicApi.handleOperation(
      "dispatchManualRun",
      this.request("/api/v1/manual-runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectSlug: "default",
          trigger: "missing",
          actor: "legacy-operator",
          deliveryKey: "upgrade-proof",
          input: {},
        }),
      }),
    );
    return { status: response.status, body: await response.json() };
  }

  async stop(): Promise<void> {
    await this.hub.stop();
    await this.database.close();
  }

  private request(path: string, init: RequestInit): Request {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.apiKey}`);
    return new Request(`http://upgrade.test${path}`, { ...init, headers });
  }
}

async function seedHistoricalIdentity(url: string): Promise<void> {
  const client = await createPostgresQueryRuntime(url);

  try {
    await client.query(`
      insert into "user" (id, name, email)
        values ('user-phase-zero', 'Phase Zero User', 'phase-zero@example.com');
      insert into organization (id, name, slug)
        values ('organization-phase-zero', 'Phase Zero', 'phase-zero');
      insert into account (id, account_id, provider_id, user_id, password)
        values ('account-phase-zero', 'phase-zero@example.com', 'credential',
                'user-phase-zero', 'immutable-password-hash');
      insert into session (id, expires_at, token, user_id, active_organization_id)
        values ('session-phase-zero', now() + interval '1 day', 'phase-zero-session-token',
                'user-phase-zero', 'organization-phase-zero');
      insert into member (id, organization_id, user_id, role)
        values ('member-phase-zero', 'organization-phase-zero', 'user-phase-zero', 'owner');
      insert into invitation
        (id, organization_id, email, role, status, expires_at, inviter_id)
        values ('invitation-phase-zero', 'organization-phase-zero', 'invitee@example.com',
                'member', 'pending', now() + interval '1 day', 'user-phase-zero');
    `);
  } finally {
    await client.close();
  }
}

async function exactIdentitySnapshot(url: string) {
  const client = await createPostgresQueryRuntime(url);

  try {
    const result = await client.query<{
      account_id: string;
      active_organization_id: string;
      invitation_created: boolean;
      invitation_id: string;
      invitation_role: string;
      invitation_status: string;
      member_id: string;
      member_role: string;
      organization_id: string;
      session_id: string;
      user_id: string;
    }>(`
      select account.id as account_id,
             session.active_organization_id,
             invitation.created_at is not null as invitation_created,
             invitation.id as invitation_id,
             invitation.role as invitation_role,
             invitation.status as invitation_status,
             member.id as member_id,
             member.role as member_role,
             organization.id as organization_id,
             session.id as session_id,
             "user".id as user_id
      from "user"
      join account on account.user_id = "user".id
      join session on session.user_id = "user".id
      join member on member.user_id = "user".id
      join organization on organization.id = member.organization_id
      join invitation on invitation.organization_id = organization.id
      where "user".id = 'user-phase-zero'
    `);
    const row = result.rows[0]!;
    return {
      accountId: row.account_id,
      activeOrganizationId: row.active_organization_id,
      invitationCreated: row.invitation_created,
      invitationId: row.invitation_id,
      invitationRole: row.invitation_role,
      invitationStatus: row.invitation_status,
      memberId: row.member_id,
      memberRole: row.member_role,
      organizationId: row.organization_id,
      sessionId: row.session_id,
      userId: row.user_id,
    };
  } finally {
    await client.close();
  }
}

function databaseUrl(postgres: StartedPostgreSqlContainer, prefix: string): string {
  const url = new URL(postgres.getConnectionUri());
  url.pathname = `/${prefix}_${randomUUID().replaceAll("-", "")}`;
  return url.toString();
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

async function poolQuery<Row extends QueryRow = QueryRow>(
  url: string,
  text: string,
  values: unknown[] = [],
) {
  const client = await createPostgresQueryRuntime(url);

  try {
    return await client.query<Row>(text, values);
  } finally {
    await client.close();
  }
}
