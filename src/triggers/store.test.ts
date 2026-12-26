import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { isScriptStep, parseCompiledHubConfig } from "../config/compiler.js";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { OrganizationTriggerNotFoundError } from "../db/errors.js";
import type { Database } from "../db/types.js";
import {
  acceptingAgentValidator,
  catalogAgentValidator,
  disconnectedAgentValidator,
} from "../test-utils/agent-validator.js";
import { TriggerDocumentError } from "./configuration/index.js";
import { OrganizationTriggerStore } from "./store.js";

describe("organization trigger store", () => {
  it("creates and updates one hidden runtime without exposing a project", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());
    const first = await store.save({ yaml: triggerYaml(true), userId: null });
    const second = await store.save({
      triggerId: first.id,
      yaml: triggerYaml(false),
      userId: null,
    });

    assert.equal(second.id, first.id);
    assert.equal(second.runtimeProjectId, first.runtimeProjectId);
    assert.equal(second.enabled, false);
    assert.equal((await database.listProjectsForOrganization("org")).length, 0);
    assert.equal((await store.activeRevision(second)).version, 2);
  });

  it("shortens the unwritten idle limit to a shorter time limit", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());
    const yaml = triggerYaml(true)
      .replace("max_runtime: 1h", "max_runtime: 5m")
      .replace("  idle_timeout: 5m\n", "");

    const saved = await store.save({ yaml, userId: null });

    const { normalizedConfiguration } = await store.activeRevision(saved);
    const [step] = parseCompiledHubConfig(normalizedConfiguration).triggers[0]?.steps ?? [];
    assert.equal(step !== undefined && "idleTimeoutMs" in step && step.idleTimeoutMs, 300_000);
  });

  it("names the event a missing repository was written under, with no stray colon", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());
    const tooLong = triggerYaml(true).replace("max_runtime: 1h", "max_runtime: 1m");
    const unknownRepository = triggerYaml(true).replace(
      /^on:\n(?: {2}.*\n)+/mu,
      "on:\n  github.issue_created:\n    filters: { repo: acme/nope, from_users: [a] }\n",
    );

    await assert.rejects(
      store.save({ yaml: tooLong, userId: null }),
      /TriggerDocumentError: step run idle_timeout/u,
    );
    await assert.rejects(
      store.save({ yaml: unknownRepository, userId: null }),
      /TriggerDocumentError: on\.github\.issue_created\.filters\.repo: "acme\/nope"/u,
    );
  });

  it("fails validation before creating storage when the daemon is unknown", async () => {
    const database = await createTestDatabase({ organizationIds: ["org"] });
    const store = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());

    await assert.rejects(store.save({ yaml: triggerYaml(true), userId: null }), /daemon/u);
    assert.equal((await store.list()).length, 0);
    assert.equal((await database.listProjectsForOrganization("org")).length, 0);
  });

  it.each([
    ["a relative working directory", "cwd: workspace", /absolute path/iu],
    ["an omitted execution mode", "provider: codex, mode: full-access", /mode.*required/iu],
  ])("rejects %s at the authoring boundary", async (_name, authored, expected) => {
    const database = await createTestDatabase({ organizationIds: ["org"] });
    const store = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());
    const yaml = triggerYaml(true).replace(
      authored === "cwd: workspace" ? "cwd: /workspace" : authored,
      authored === "cwd: workspace" ? authored : "provider: codex",
    );

    await assert.rejects(store.save({ yaml, userId: null }), expected);
  });

  /**
   * The production failures: `Invalid mode 'default' for provider 'opencode'. Available modes:
   * build, plan` was thrown by the daemon at launch, after Hub had accepted the document. The
   * daemon's catalog is the authority, and Hub asks it before anything is stored.
   */
  it("rejects a mode the target daemon does not offer, before creating storage", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(
      database,
      "org",
      catalogAgentValidator({ opencode: { modes: ["build", "plan"] } }),
    );

    await assert.rejects(
      store.save({
        yaml: triggerYaml(true).replace(
          "agent: { provider: codex, mode: full-access }",
          "agent: { provider: opencode, mode: default }",
        ),
        userId: null,
      }),
      /run\.agent\.mode: Mode 'default' is not available for provider 'opencode'/u,
    );
    assert.equal((await store.list()).length, 0);
  });

  it("rejects a model the target daemon does not offer", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(
      database,
      "org",
      catalogAgentValidator({ codex: { models: ["gpt-5.4"], modes: ["full-access"] } }),
    );

    await assert.rejects(
      store.save({
        yaml: triggerYaml(true).replace(
          "agent: { provider: codex, mode: full-access }",
          "agent: { provider: codex, model: gpt-2, mode: full-access }",
        ),
        userId: null,
      }),
      /run\.agent\.model: Model 'gpt-2' is not available/u,
    );
  });

  /**
   * A daemon refuses Hub's tool policy for a provider whose contract takes none, so a provider
   * outside the unattended table is refused at save, without asking the daemon.
   */
  it.each(["gemini", "copilot"])(
    "rejects provider %s, which cannot run unattended, without asking the daemon",
    async (provider) => {
      const database = await enrolledDatabase();
      const store = new OrganizationTriggerStore(
        database,
        "org",
        catalogAgentValidator({ [provider]: { modes: ["full-access"] } }),
      );

      await assert.rejects(
        store.save({
          yaml: triggerYaml(true).replace("provider: codex", `provider: ${provider}`),
          userId: null,
        }),
        new RegExp(
          `run\\.agent\\.provider: Provider '${provider}' cannot run unattended Hub automations; select Claude, Codex, OpenCode, or omp`,
          "u",
        ),
      );
    },
  );

  it.each([
    ["claude", "default"],
    ["codex", "full-access"],
    ["opencode", "build"],
    ["omp", "full"],
  ])("accepts provider %s in mode %s", async (provider, mode) => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(
      database,
      "org",
      catalogAgentValidator({ [provider]: { modes: [mode] } }),
    );

    const saved = await store.save({
      yaml: triggerYaml(true).replace(
        "agent: { provider: codex, mode: full-access }",
        `agent: { provider: ${provider}, mode: ${mode} }`,
      ),
      userId: null,
    });

    assert.equal(saved.enabled, true);
  });

  /**
   * omp prompts for approval in `write` and `ask`. Hub never answers a prompt, so a run in either
   * mode would idle until its timeout. The daemon offers the modes, so only Hub can refuse them.
   */
  it.each(["write", "ask"])("rejects omp in mode %s, which prompts for approval", async (mode) => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(
      database,
      "org",
      catalogAgentValidator({ omp: { modes: ["full", "write", "ask"] } }),
    );

    await assert.rejects(
      store.save({
        yaml: triggerYaml(true).replace(
          "agent: { provider: codex, mode: full-access }",
          `agent: { provider: omp, mode: ${mode} }`,
        ),
        userId: null,
      }),
      new RegExp(
        `run\\.agent\\.mode: Mode '${mode}' is not allowed: provider 'omp' runs unattended only in mode 'full', because it approves every tool call and Hub cannot answer approval prompts`,
        "u",
      ),
    );
    assert.equal((await store.list()).length, 0);
  });

  it("rejects omp without a mode", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(
      database,
      "org",
      catalogAgentValidator({ omp: { modes: ["full"] } }),
    );

    await assert.rejects(
      store.save({
        yaml: triggerYaml(true).replace(
          "agent: { provider: codex, mode: full-access }",
          "agent: { provider: omp }",
        ),
        userId: null,
      }),
      /mode.*required/iu,
    );
  });

  it("refuses a new trigger while the target daemon cannot be asked", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(database, "org", disconnectedAgentValidator());

    await assert.rejects(
      store.save({ yaml: triggerYaml(true), userId: null }),
      /run\.target\.daemon: "devbox" is not connected, so Hub cannot check this agent against it/u,
    );
  });

  it("still saves a prompt edit while the daemon is offline when the agent is unchanged", async () => {
    const database = await enrolledDatabase();
    const connected = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());
    const trigger = await connected.save({ yaml: triggerYaml(true), userId: null });
    const offline = new OrganizationTriggerStore(database, "org", disconnectedAgentValidator());

    const edited = await offline.save({
      triggerId: trigger.id,
      yaml: triggerYaml(true).replace("prompt: Handle it", "prompt: Handle it carefully"),
      userId: null,
    });
    assert.equal((await offline.activeRevision(edited)).version, 2);

    await assert.rejects(
      offline.save({
        triggerId: trigger.id,
        yaml: triggerYaml(true).replace("mode: full-access", "mode: read-only"),
        userId: null,
      }),
      /"devbox" is not connected/u,
    );
  });

  it("refuses an update for a trigger that is gone before it checks the daemon", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(database, "org", disconnectedAgentValidator());

    await assert.rejects(
      store.save({ triggerId: randomUUID(), yaml: triggerYaml(true), userId: null }),
      OrganizationTriggerNotFoundError,
    );
    assert.deepEqual(await store.list(), []);
  });

  it("validates every agent choice against the daemon", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(
      database,
      "org",
      catalogAgentValidator({
        codex: { modes: ["full-access"] },
        opencode: { modes: ["build"] },
      }),
    );

    await assert.rejects(
      store.save({
        yaml: triggerYaml(true)
          .replace(
            "on:\n",
            "inputs:\n  runtime: { type: string, required: true, choices: [fast, slow] }\non:\n",
          )
          .replace(
            "agent: { provider: codex, mode: full-access }",
            `agent:
    select: \${{ paseo.inputs.runtime }}
    choices:
      fast: { provider: codex, mode: full-access }
      slow: { provider: opencode, mode: default }`,
          ),
        userId: null,
      }),
      /run\.agent\.choices\.slow\.mode: Mode 'default' is not available/u,
    );
  });
});

describe("steps documents through the save path", () => {
  const stepsYaml = (extra = "", target = "devbox") => `name: manual-task
on:
  manual.run:
    filters: { from_users: [alice] }
target: { daemon: ${target}, cwd: /workspace }
steps:
  - id: plan
    agent: { provider: codex, mode: full-access }
    prompt: Plan it
${extra}`;
  const reviewStep = `  - id: review
    agent: { provider: codex, mode: full-access }
    prompt: Review it
    max_runtime: 25h
`;

  async function issuesOf(promise: Promise<unknown>): Promise<{ path: string; message: string }[]> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof TriggerDocumentError) {
        return error.issues.map(({ path, message }) => ({ path: path.join("."), message }));
      }
      throw error;
    }
    return [];
  }

  it("reports a step deadline over the limit as an issue on that step", async () => {
    const store = new OrganizationTriggerStore(
      await enrolledDatabase(),
      "org",
      acceptingAgentValidator(),
    );
    assert.deepEqual(await issuesOf(store.save({ yaml: stepsYaml(reviewStep), userId: null })), [
      { path: "steps.1.max_runtime", message: "step review max_runtime must not exceed 24h" },
    ]);
  });

  it("puts an unknown daemon on the target", async () => {
    const store = new OrganizationTriggerStore(
      await enrolledDatabase(),
      "org",
      acceptingAgentValidator(),
    );
    const [issue] = await issuesOf(store.save({ yaml: stepsYaml("", "ghost"), userId: null }));
    assert.equal(issue?.path, "target.daemon");
    assert.match(issue?.message ?? "", /"ghost" does not match any daemon/u);
  });

  it("saves an added script step while the daemon is offline when the agents are unchanged", async () => {
    const database = await enrolledDatabase();
    const connected = new OrganizationTriggerStore(database, "org", acceptingAgentValidator());
    const trigger = await connected.save({ yaml: stepsYaml(), userId: null });
    const offline = new OrganizationTriggerStore(database, "org", disconnectedAgentValidator());

    const edited = await offline.save({
      triggerId: trigger.id,
      yaml: stepsYaml("  - id: notify\n    script: ./notify.sh\n"),
      userId: null,
    });
    assert.equal((await offline.activeRevision(edited)).version, 2);
  });
});

describe("script triggers through the save path", () => {
  const scriptYaml = (on: string) => `name: build-it
on:
${on}run:
  target: { daemon: devbox, cwd: /workspace }
  script: ./build.sh
`;
  const notification = (filters: string) =>
    scriptYaml(`  github.notification:\n    filters: { ${filters} }\n`);

  it("saves a script on a notification filtered by repo and a safe reason", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(database, "org", disconnectedAgentValidator());
    const saved = await store.save({
      yaml: notification("repo: acme/webapp, reason: review_requested"),
      userId: null,
    });
    assert.equal((await store.activeRevision(saved)).version, 1);
  });

  it("saves a manual script with a named actor", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(database, "org", disconnectedAgentValidator());
    const saved = await store.save({
      yaml: scriptYaml("  manual.run:\n    filters: { from_users: [alice] }\n"),
      userId: null,
    });
    const revision = await database.findActiveProjectConfiguration(saved.runtimeProjectId);
    assert.ok(revision);
    const trigger = parseCompiledHubConfig(revision.normalizedConfiguration).triggers[0];
    assert.ok(trigger);
    assert.equal(trigger.on, "manual.run");
    assert.deepEqual(trigger.filters?.from_users, ["alice"]);
    const step = trigger.steps[0];
    assert.ok(step && isScriptStep(step));
    assert.equal(step.script, "./build.sh");
  });

  it.each([
    [
      "a wildcard audience",
      scriptYaml(
        '  slack.mention:\n    connection: acme-slack\n    filters: { from_users: ["*"] }\n',
      ),
      /needs filters\.from_users that names the people/u,
    ],
    [
      "no audience",
      scriptYaml("  slack.mention:\n    connection: acme-slack\n"),
      /needs filters\.from_users that names the people/u,
    ],
    [
      "a manual wildcard audience",
      scriptYaml('  manual.run:\n    filters: { from_users: ["*"] }\n'),
      /needs filters\.from_users that names the people/u,
    ],
    [
      "a notification reason a third party can cause",
      notification("repo: acme/webapp, reason: mention"),
      /filters\.reason "mention" is not allowed for a script/u,
    ],
    [
      "a notification with only a repo",
      notification("repo: acme/webapp"),
      /Set both filters\.repo and filters\.reason/u,
    ],
  ])("refuses %s before anything is stored", async (_name, yaml, expected) => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(database, "org", disconnectedAgentValidator());
    await assert.rejects(store.save({ yaml, userId: null }), expected);
    assert.equal((await store.list()).length, 0);
    assert.equal((await database.listProjectsForOrganization("org")).length, 0);
  });

  it("refuses to edit a saved script trigger into an open one", async () => {
    const database = await enrolledDatabase();
    const store = new OrganizationTriggerStore(database, "org", disconnectedAgentValidator());
    const saved = await store.save({
      yaml: notification("repo: acme/webapp, reason: author"),
      userId: null,
    });
    await assert.rejects(
      store.save({
        triggerId: saved.id,
        yaml: notification("repo: acme/webapp, reason: subscribed"),
        userId: null,
      }),
      /not allowed for a script/u,
    );
    assert.equal((await store.activeRevision(saved)).version, 1);
  });
});

async function enrolledDatabase(): Promise<Database> {
  const database = await createTestDatabase({ organizationIds: ["org"] });
  await database.issueEnrollmentToken({
    id: "2f8c3159-74da-4e6b-903c-5d9eaf416003",
    verifier: "token-verifier",
    organizationId: "org",
    expiresAt: new Date("2026-08-29T22:00:00.000Z"),
    consumedAt: null,
  });
  await database.enrollDaemon({
    daemonId: "3a9d426a-85eb-4f7c-a14d-6eafb0527104",
    idempotencyKey: "daemon-key",
    suggestedSlug: "devbox",
    tokenVerifier: "token-verifier",
    serverId: "server",
    daemonPublicKey: "public-key",
    credentialVerifier: "credential-verifier",
    permissions: ["hub.execute"],
    now: new Date("2026-08-29T21:00:00.000Z"),
  });
  return database;
}

function triggerYaml(enabled: boolean): string {
  return `name: manual-task
enabled: ${String(enabled)}
on:
  manual.run: {}
run:
  target: { daemon: devbox, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Handle it
  max_runtime: 1h
  idle_timeout: 5m
`;
}
