import { PGlite, type PGliteOptions } from "@electric-sql/pglite";
import { onTestFinished } from "vitest";
import { createDatabase } from "../pg.js";
import { embeddedClientRuntime } from "../runtime/internal/embedded.js";
import type { DatabaseRuntimeBundle } from "../runtime/index.js";
import type {
  AgentExecutionRecord,
  Database,
  DiscordConnectionRecord,
  GitHubConnectionRecord,
  GitHubRepositoryRecord,
  LinearConnectionRecord,
  SlackConnectionRecord,
} from "../types.js";
import { pool, type Instance } from "./embedded-pool.js";
import type { ScheduleStore } from "../../triggers/schedule/index.js";
import type { GitHubNotificationStore } from "../../triggers/github-notifications/index.js";

export interface TestMembership {
  userId: string;
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  membershipId: string;
  role: "owner" | "admin" | "member";
}

export interface TestDatabaseOptions {
  schedules?: ScheduleStore;
  githubNotifications?: GitHubNotificationStore;
  onInsertAgentExecution?: (execution: AgentExecutionRecord) => void;
  organizationIds?: readonly string[];
  memberships?: readonly TestMembership[];
  slackConnections?: readonly SlackConnectionRecord[];
  linearConnections?: readonly LinearConnectionRecord[];
  githubConnections?: readonly GitHubConnectionRecord[];
  githubRepositories?: readonly GitHubRepositoryRecord[];
  discordConnections?: readonly DiscordConnectionRecord[];
  unsupportedLinearReceiptsPerHour?: number;
}

const MAX_IDLE = 3;
const databaseRuntimes = new WeakMap<Database, DatabaseRuntimeBundle>();

/**
 * A migrated, empty PGlite database for one test. Instances are reused: migrating takes about a
 * second and loading a snapshot half a second, while emptying a used instance takes milliseconds.
 */
export async function createTestDatabase(options: TestDatabaseOptions = {}): Promise<Database> {
  const instance = pool.idle.pop() ?? (await openInstance());
  releaseWhenDone(instance);
  const bundle = embeddedClientRuntime(instance.client);
  // The pool owns the client, so closing a test's database must leave it open.
  bundle.runtime.close = async () => undefined;
  const database = createDatabase(
    bundle.runtime,
    bundle.locks,
    options.unsupportedLinearReceiptsPerHour,
  );
  databaseRuntimes.set(database, bundle);
  await seed(bundle, options);
  provisionProjectOwners(database, bundle);
  overrideStores(database, options);
  return database;
}

/**
 * One database per worker, never emptied, for support services that any number of tests can share.
 * Nothing a test asserts on may live here.
 */
export function sharedTestDatabase(): Promise<Database> {
  return (pool.shared ??= openInstance().then(({ client }) => {
    const bundle = embeddedClientRuntime(client);
    const database = createDatabase(bundle.runtime, bundle.locks);
    databaseRuntimes.set(database, bundle);
    return database;
  }));
}

export function testDatabaseRuntime(database: Database) {
  return bundleFor(database).runtime;
}

export function testDatabaseLocks(database: Database) {
  return bundleFor(database).locks;
}

function bundleFor(database: Database): DatabaseRuntimeBundle {
  const bundle = databaseRuntimes.get(database);
  if (bundle === undefined) throw new Error("database was not created by createTestDatabase");
  return bundle;
}

function releaseWhenDone(instance: Instance): void {
  const release = async () => {
    // A few instances cover a test that opens more than one; each extra costs about 200 MB.
    if (pool.idle.length >= MAX_IDLE) {
      await instance.client.close();
      return;
    }
    await empty(instance.client);
    pool.idle.push(instance);
  };
  try {
    onTestFinished(release);
  } catch {
    pool.fileScoped.push(() => void release());
  }
}

// Read when the worker first loads this module, before any test has installed fake timers.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

/**
 * Postgres arms timers of its own, such as a 10 second one that reports table statistics, and
 * whether it does depends on how long ago it last reported. Inside a fake-timer test those would
 * be counted and advanced along with the code under test. PGlite runs Postgres synchronously, so
 * the real timers are in place for exactly that long.
 */
function withRealTimers<T>(run: () => T): T {
  const installed = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  Object.assign(globalThis, { setTimeout: armRealTimer, clearTimeout: realClearTimeout });
  try {
    return run();
  } finally {
    Object.assign(globalThis, installed);
  }
}

// A timer that fires runs Postgres again, which may arm the next one.
function armRealTimer(callback: () => void, ms: number): NodeJS.Timeout {
  return realSetTimeout(() => withRealTimers(callback), ms);
}

function keepPostgresTimersReal(client: PGlite): void {
  const execute = client.execProtocolRawSync.bind(client);
  client.execProtocolRawSync = (message) => withRealTimers(() => execute(message));
}

let starting: Promise<unknown> = Promise.resolve();

/**
 * Starting Postgres arms a timer too, outside any call that can be wrapped, so `setTimeout` stays
 * redirected until it is ready. Starts take turns so that each restores what it replaced.
 */
function startClient(options?: PGliteOptions): Promise<PGlite> {
  const next = starting.then(async () => {
    const installed = globalThis.setTimeout;
    Object.assign(globalThis, { setTimeout: armRealTimer });
    try {
      const client = new PGlite(options);
      keepPostgresTimersReal(client);
      await client.waitReady;
      return client;
    } finally {
      Object.assign(globalThis, { setTimeout: installed });
    }
  });
  starting = next.catch(() => undefined);
  return next;
}

async function openInstance(): Promise<Instance> {
  pool.snapshot ??= migratedSnapshot();
  return { client: await startClient({ loadDataDir: await pool.snapshot }) };
}

async function migratedSnapshot(): Promise<Blob | File> {
  const client = await startClient();
  await embeddedClientRuntime(client).runtime.migrate();
  await empty(client);
  const snapshot = await client.dumpDataDir("none");
  await client.close();
  return snapshot;
}

// Deleting only from tables that hold rows is far cheaper than truncating all of them.
async function empty(client: PGlite): Promise<void> {
  await client.exec(`
    rollback;
    set session_replication_role = replica;
    do $$
    declare
      target record;
      populated boolean;
    begin
      for target in select tablename from pg_tables where schemaname = 'public' loop
        execute format('select exists (select 1 from public.%I)', target.tablename) into populated;
        if populated then execute format('delete from public.%I', target.tablename); end if;
      end loop;
      for target in select sequencename from pg_sequences
        where schemaname = 'public' and last_value is not null loop
        execute format('alter sequence public.%I restart', target.sequencename);
      end loop;
    end $$;
    set session_replication_role = origin;
  `);
}

async function seed(
  { runtime }: DatabaseRuntimeBundle,
  options: TestDatabaseOptions,
): Promise<void> {
  // Memberships first: they carry the organization's name and slug.
  for (const membership of options.memberships ?? []) {
    await insertOrganization(
      runtime,
      membership.organizationId,
      membership.organizationName,
      membership.organizationSlug,
    );
    await insertUser(runtime, membership.userId);
    await runtime.query(
      `insert into member (id, organization_id, user_id, role) values ($1, $2, $3, $4)`,
      [membership.membershipId, membership.organizationId, membership.userId, membership.role],
    );
  }
  for (const organizationId of options.organizationIds ?? []) {
    await insertOrganization(runtime, organizationId, organizationId, organizationId);
  }
  await seedConnections(runtime, options);
}

async function insertOrganization(
  runtime: DatabaseRuntimeBundle["runtime"],
  id: string,
  name: string,
  slug: string,
): Promise<void> {
  await runtime.query(
    `insert into organization (id, name, slug) values ($1, $2, $3) on conflict (id) do nothing`,
    [id, name, slug],
  );
}

async function seedConnections(
  runtime: DatabaseRuntimeBundle["runtime"],
  options: TestDatabaseOptions,
): Promise<void> {
  await seedGitHubConnections(runtime, options.githubConnections ?? []);
  await seedSlackConnections(runtime, options.slackConnections ?? []);
  await seedLinearConnections(runtime, options.linearConnections ?? []);
  await seedDiscordConnections(runtime, options.discordConnections ?? []);
  await seedGitHubRepositories(runtime, options.githubRepositories ?? []);
}

async function seedDiscordConnections(
  runtime: DatabaseRuntimeBundle["runtime"],
  rows: readonly DiscordConnectionRecord[],
): Promise<void> {
  for (const row of rows) {
    await runtime.query(
      `insert into discord_connections (id, organization_id, guild_id, provider_application_id,
         slug, guild_name)
       values ($1, $2, $3, $4, $5, $6)`,
      [row.id, row.organizationId, row.guildId, row.providerApplicationId, row.slug, row.guildName],
    );
  }
}

async function seedGitHubRepositories(
  runtime: DatabaseRuntimeBundle["runtime"],
  rows: readonly GitHubRepositoryRecord[],
): Promise<void> {
  for (const row of rows) {
    await runtime.query(
      `insert into github_repositories (organization_id, connection_id, repository_id,
         full_name, default_branch)
       values ($1, $2, $3, $4, $5)`,
      [row.organizationId, row.connectionId, row.repositoryId, row.fullName, row.defaultBranch],
    );
  }
}

async function seedGitHubConnections(
  runtime: DatabaseRuntimeBundle["runtime"],
  rows: readonly GitHubConnectionRecord[],
): Promise<void> {
  for (const row of rows) {
    await runtime.query(
      `insert into github_connections (id, organization_id, installation_id,
         provider_application_id, slug, account_id, account_login, account_type, status)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        row.id,
        row.organizationId,
        row.installationId,
        row.providerApplicationId,
        row.slug,
        row.accountId,
        row.accountLogin,
        row.accountType,
        row.status,
      ],
    );
  }
}

async function seedSlackConnections(
  runtime: DatabaseRuntimeBundle["runtime"],
  rows: readonly SlackConnectionRecord[],
): Promise<void> {
  for (const row of rows) {
    await runtime.query(
      `insert into slack_connections (id, organization_id, team_id, provider_application_id,
         slug, team_name, bot_user_id, bot_access_token, scopes)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        row.id,
        row.organizationId,
        row.teamId,
        row.providerApplicationId,
        row.slug,
        row.teamName,
        row.botUserId,
        row.botAccessToken,
        JSON.stringify(row.scopes),
      ],
    );
  }
}

async function seedLinearConnections(
  runtime: DatabaseRuntimeBundle["runtime"],
  rows: readonly LinearConnectionRecord[],
): Promise<void> {
  for (const row of rows) {
    await runtime.query(
      `insert into linear_connections (id, organization_id, linear_organization_id,
         provider_application_id, slug, linear_organization_name, app_user_id, access_token,
         refresh_token, access_token_expires_at, scopes)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        row.id,
        row.organizationId,
        row.linearOrganizationId,
        row.providerApplicationId,
        row.slug,
        row.linearOrganizationName,
        row.appUserId,
        row.accessToken,
        row.refreshToken,
        row.accessTokenExpiresAt,
        JSON.stringify(row.scopes),
      ],
    );
  }
}

/**
 * Lets a test create a project without first writing the organization and creator rows that the
 * foreign keys require. Rows the test seeded itself are left as they are.
 */
function provisionProjectOwners(database: Database, { runtime }: DatabaseRuntimeBundle): void {
  const createProject = database.createProject.bind(database);
  database.createProject = async (input) => {
    const { organizationId, createdByUserId: userId } = input;
    await insertOrganization(runtime, organizationId, organizationId, organizationId);
    if (userId !== null) {
      await insertUser(runtime, userId);
      await runtime.query(
        `insert into member (id, organization_id, user_id, role) values ($1, $2, $3, 'owner')
         on conflict do nothing`,
        [`${organizationId}:${userId}`, organizationId, userId],
      );
    }
    return createProject(input);
  };
}

async function insertUser(
  runtime: DatabaseRuntimeBundle["runtime"],
  userId: string,
): Promise<void> {
  await runtime.query(
    `insert into "user" (id, name, email) values ($1, $1, $2) on conflict do nothing`,
    [userId, `${userId}@example.test`],
  );
}

function overrideStores(database: Database, options: TestDatabaseOptions): void {
  const { schedules, githubNotifications, onInsertAgentExecution } = options;
  if (schedules !== undefined) Object.defineProperty(database, "schedules", { value: schedules });
  if (githubNotifications !== undefined) {
    Object.defineProperty(database, "githubNotifications", { value: githubNotifications });
  }
  if (onInsertAgentExecution !== undefined) {
    const insert = database.insertAgentExecution.bind(database);
    database.insertAgentExecution = async (input) => {
      const execution = await insert(input);
      onInsertAgentExecution(execution);
      return execution;
    };
  }
}
