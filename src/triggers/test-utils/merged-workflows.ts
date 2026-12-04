import { compileHubBundle, type HubBundleFile } from "../../config/bundle.js";
import type { Database, OrganizationTriggerRecord } from "../../db/types.js";
import {
  enrollTestDaemon,
  TEST_DAEMON_ID,
  TEST_DAEMON_SLUG,
} from "../../test-utils/project-configuration.js";
import { migrateLegacyProjectTriggers } from "../migration.js";

function workflow(name: string): HubBundleFile {
  const step = (id: string) =>
    `  - { id: ${id}, environment: runner, max_runtime: 1h, idle_timeout: 10m, agent: codex, prompt: [{ text: go }] }\n`;
  return {
    path: `.paseo/workflows/${name}.yml`,
    content: `name: ${name}\non: manual.run\nmax_runtime: 2h\nfilters: { from_users: ["*"] }\nsteps:\n${step("first")}${step("second")}`,
  };
}

async function legacyProject(database: Database, organizationId: string, slug: string) {
  const project = await database.createProject({
    organizationId,
    name: slug,
    slug,
    createdByUserId: null,
  });
  const environments = `environments:\n  runner: { kind: daemon, daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }\nagents:\n  codex: { provider: codex, model: gpt-5.6-sol }\n`;
  const bundle = compileHubBundle([
    { path: ".paseo/hub.yml", content: environments },
    workflow("request"),
  ]);
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: {
      kind: "manual",
      bundle: { authoredHash: bundle.authoredHash, files: bundle.files },
    },
    normalizedConfiguration: {
      ...bundle.configuration,
      environments: bundle.configuration.environments.map((environment) =>
        Object.assign({}, environment, { daemonId: TEST_DAEMON_ID }),
      ),
    },
    contentHash: bundle.authoredHash,
  });
  await database.activateProjectConfigurationRevision(project.id, revision.id, []);
}

function named(triggers: readonly OrganizationTriggerRecord[], name: string) {
  const found = triggers.find((trigger) => trigger.name === name);
  if (found === undefined) throw new Error(`migrated trigger ${name} is missing`);
  return found;
}

/**
 * Two projects each hold a multi-step workflow called "request". Migration keeps the first under
 * that name and renames the second to "paseo-request" while its compiled name stays "request".
 */
export async function migrateMergedWorkflows(database: Database, organizationId: string) {
  await enrollTestDaemon(database, organizationId);
  await legacyProject(database, organizationId, "hub");
  await legacyProject(database, organizationId, "paseo");
  await migrateLegacyProjectTriggers(database);
  const triggers = await database.listOrganizationTriggers(organizationId);
  return { plain: named(triggers, "request"), renamed: named(triggers, "paseo-request") };
}
