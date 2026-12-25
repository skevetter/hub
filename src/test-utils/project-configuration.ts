import { randomUUID } from "node:crypto";
import { compileHubConfig, compiledConfigurationHash } from "../config/compiler.js";
import {
  ProjectConfigurationStore,
  type CompiledProjectConfiguration,
} from "../configuration/store.js";
import type { Database, ProjectConfigurationRevisionRecord, ProjectRecord } from "../db/types.js";

export const TEST_DAEMON_ID = "10000000-0000-4000-8000-000000000001";
export const TEST_DAEMON_SLUG = "daemon-10000000";

export interface ActiveProjectConfigurationFixture {
  project: ProjectRecord;
  revision: ProjectConfigurationRevisionRecord;
  store: ProjectConfigurationStore;
}

export async function createActiveProjectConfiguration(
  database: Database,
  rawConfiguration: unknown,
  options: {
    organizationId?: string;
    projectSlug?: string;
    userId?: string;
  } = {},
): Promise<ActiveProjectConfigurationFixture> {
  const organizationId = options.organizationId ?? "org_1";
  const userId = options.userId ?? "test-user";
  const projectSlug = options.projectSlug ?? `project-${randomUUID()}`;
  const project = await database.createProject({
    organizationId,
    name: projectSlug,
    slug: projectSlug,
    createdByUserId: userId,
  });
  const configuration = compileTestDaemonReferences(rawConfiguration);
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "test" },
    normalizedConfiguration: configuration,
    contentHash: compiledConfigurationHash(configuration),
    createdByUserId: userId,
  });
  await database.activateProjectConfigurationRevision(project.id, revision.id);
  return {
    project,
    revision,
    store: new ProjectConfigurationStore(database, project.id),
  };
}

function compileTestDaemonReferences(rawConfiguration: unknown): CompiledProjectConfiguration {
  const configuration = compileHubConfig(rawConfiguration);
  return {
    ...configuration,
    environments: configuration.environments.map((environment) => {
      if (environment.kind !== "daemon") return environment;
      // Authored configuration names one daemon; only a trigger document compiles a list.
      const { daemons: _none, ...single } = environment;
      return Object.assign(single, {
        daemonId: single.daemon === TEST_DAEMON_SLUG ? TEST_DAEMON_ID : `daemon-${single.daemon}`,
      });
    }),
  };
}

export async function enrollTestDaemon(
  database: Database,
  organizationId = "org_1",
  daemonId = TEST_DAEMON_ID,
): Promise<void> {
  const tokenVerifier = `token-verifier-${randomUUID()}`;
  await database.issueEnrollmentToken({
    id: randomUUID(),
    verifier: tokenVerifier,
    organizationId,
    expiresAt: new Date("2026-08-06T12:00:00.000Z"),
    consumedAt: null,
  });
  await database.enrollDaemon({
    tokenVerifier,
    daemonId,
    idempotencyKey: `runner-idempotency-${organizationId}-${daemonId}`,
    serverId: "server-1",
    daemonPublicKey: "public-key",
    credentialVerifier: "credential-verifier",
    permissions: ["hub.execute"],
    now: new Date("2026-08-06T11:00:00.000Z"),
  });
}
