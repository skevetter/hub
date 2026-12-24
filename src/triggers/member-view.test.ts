import { beforeAll, describe, expect, it } from "vitest";
import type { AuthServer } from "../auth/server.js";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { compileHubBundle } from "../config/bundle.js";
import { ProjectCommandError } from "../projects/command-error.js";
import { acceptingAgentValidator } from "../test-utils/agent-validator.js";
import { enrollTestDaemon, TEST_DAEMON_SLUG } from "../test-utils/project-configuration.js";
import { TriggerDashboard } from "./dashboard.js";
import { migrateLegacyProjectTriggers } from "./migration.js";
import { OrganizationTriggerStore } from "./store.js";

const SENTINEL = {
  caller: "SENTINEL-CALLER",
  env: "SENTINEL-ENV-VALUE",
  prompt: "SENTINEL-PROMPT-TEXT",
  script: "SENTINEL-SCRIPT-TEXT",
  condition: "SENTINEL-CONDITION",
  model: "SENTINEL-MODEL",
};

const AGENT_YAML = `name: sentinel-agent
on:
  manual.run:
    filters: { from_users: ["${SENTINEL.caller}"] }
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  env: { API_TOKEN: ${SENTINEL.env} }
  prompt: ${SENTINEL.prompt}
`;

const STEPS_YAML = `name: sentinel-steps
on:
  manual.run:
    filters: { from_users: ["${SENTINEL.caller}-STEPS"] }
target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
steps:
  - id: plan
    agent: { provider: codex, mode: full-access }
    prompt: ${SENTINEL.prompt}-STEPS
  - id: check
    if: "\${{ paseo.prompt != '${SENTINEL.condition}' }}"
    script: echo ${SENTINEL.script}
`;

// The daemon, directory and model are also written into env, so a reader of the summary must not
// learn them from the target or the agent label.
const SHARED_YAML = `name: sentinel-shared
on:
  manual.run:
    filters: { from_users: ["${SENTINEL.caller}-SHARED"] }
run:
  target: { daemon: &host ${TEST_DAEMON_SLUG}, cwd: &dir /workspace/${SENTINEL.model} }
  agent: { provider: codex, mode: full-access, model: &model ${SENTINEL.model} }
  env: { HOST: *host, DIR: *dir, MODEL: *model }
  prompt: Go.
`;

// The schedule's rule is also an env value, so the event summary must not state it to a member.
const SHARED_SCHEDULE_YAML = `name: sentinel-schedule
on:
  schedule.tick:
    recurrence: { start: "2026-01-01T08:15:00", rule: &rule "FREQ=DAILY", timezone: UTC }
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  env: { RULE: *rule }
  prompt: Go.
`;

// The same values reached the other way: the env value is the anchor and the event field the alias.
const ALIASED_SCHEDULE_YAML = `name: sentinel-aliased-schedule
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  env: { RULE: &rule "FREQ=DAILY" }
  prompt: Go.
on:
  schedule.tick:
    recurrence: { start: "2026-01-01T08:15:00", rule: *rule, timezone: UTC }
`;

const ALIASED_CONNECTION_YAML = `name: sentinel-aliased-connection
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  env: { CONNECTION: &connection acme-slack }
  prompt: Go.
on:
  slack.mention:
    connection: *connection
    filters: { from_users: ["*"] }
`;

const ALIASED_TIMEZONE_YAML = `name: sentinel-aliased-timezone
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  env: { ZONE: &zone UTC }
  prompt: Go.
on:
  schedule.tick:
    recurrence: { start: "2026-01-01T08:15:00", rule: "FREQ=DAILY", timezone: *zone }
`;

// An event key that is an alias, or an anchor reused elsewhere, stands for a value written
// somewhere else in the document: an env value or the prompt.
const eventKeyYaml = (variant: { name: string; run: string; key: string }) => `name: ${variant.name}
${variant.run}
on:
  ${variant.key} : { filters: { from_users: ["*"] } }
  manual.run:
    filters: { from_users: ["*"] }
`;
const RUN = `  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }`;
const ALIASED_EVENT_YAMLS = [
  eventKeyYaml({
    name: "alias-env",
    run: `run:\n${RUN}\n  env: { NOTE: &note internal.customer }\n  prompt: Go.`,
    key: "*note",
  }),
  eventKeyYaml({
    name: "alias-prompt",
    run: `run:\n${RUN}\n  prompt: &note internal.customer`,
    key: "*note",
  }),
  `${eventKeyYaml({ name: "anchored-key", run: "", key: "&note internal.customer" })}run:\n${RUN}\n  env: { NOTE: *note }\n  prompt: Go.\n`,
];

// One event, whose key the env also reuses: the editor draft would put the shared text back.
const SOLE_ANCHORED_EVENT_YAML = `name: sentinel-sole-event
on:
  &event schedule.tick :
    recurrence: { start: "2026-01-01T08:15:00", rule: "FREQ=DAILY", timezone: UTC }
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  env: { NOTE: *event }
  prompt: Go.
`;

// Two events and a reused first key: a manager has no draft either, so the stored document and
// the run history decide, and only a member is told the event is configured.
const MULTI_ANCHORED_EVENT_YAML = `name: sentinel-multi-anchored
on:
  &event schedule.tick :
    recurrence: { start: "2026-01-01T08:15:00", rule: "FREQ=DAILY", timezone: UTC }
  "manual.run":
    filters: { from_users: ["*"] }
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  env: { NOTE: *event }
  prompt: Go.
`;

// Two events leave no editor draft, so the event comes from the stored document alone.
const QUOTED_EVENT_YAML = `name: sentinel-quoted
on:
  'schedule.tick':
    recurrence: { start: "2026-01-01T08:15:00", rule: "FREQ=DAILY", timezone: UTC }
  "manual.run":
    filters: { from_users: ["*"] }
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Go.
`;

function authFor(userId: string | null): AuthServer {
  return {
    handle: async () => new Response(),
    resources: async () => {
      throw new Error("unused");
    },
    resolveOrganizationAccess: async () => {
      throw new Error("unused");
    },
    resolveAccount: async () => {
      if (userId === null) throw new Error("not signed in");
      return {
        account: { id: userId, name: userId, email: `${userId}@example.test` },
        session: { id: "session-1", activeOrganizationId: "org-1" },
        isInstanceOperator: false,
      };
    },
    rejectCookieMutation: () => undefined,
    close: async () => {},
  };
}

const MEMBERSHIPS = (["owner", "admin", "member"] as const).map((role) => ({
  userId: `user-${role}`,
  organizationId: "org-1",
  organizationName: "Acme",
  organizationSlug: "acme",
  membershipId: `membership-${role}`,
  role,
}));

const request = () => new Request("https://hub.test");

describe("trigger views by role", async () => {
  const database = await createTestDatabase({
    memberships: MEMBERSHIPS,
    slackConnections: [
      {
        id: "4f0e7f7a-2f4e-4b64-8a52-9d6b8f1f2c11",
        organizationId: "org-1",
        slug: "acme-slack",
        teamId: "T-ACME",
        teamName: "Acme",
        botUserId: "bot",
        botAccessToken: "test-token",
        scopes: ["channels:read"],
        providerApplicationId: null,
      },
    ],
  });
  const ids: Record<
    | "agent"
    | "steps"
    | "shared"
    | "schedule"
    | "aliasedSchedule"
    | "aliasedTimezone"
    | "aliasedConnection"
    | "quoted"
    | "soleEvent"
    | "multiAnchored",
    string
  > = {
    agent: "",
    steps: "",
    shared: "",
    schedule: "",
    aliasedSchedule: "",
    aliasedTimezone: "",
    aliasedConnection: "",
    quoted: "",
    soleEvent: "",
    multiAnchored: "",
  };
  const aliasedEvents: string[] = [];

  beforeAll(async () => {
    await enrollTestDaemon(database, "org-1");
    const store = new OrganizationTriggerStore(database, "org-1", acceptingAgentValidator());
    ids.agent = (await store.save({ yaml: AGENT_YAML, userId: "user-owner" })).id;
    ids.steps = (await store.save({ yaml: STEPS_YAML, userId: "user-owner" })).id;
    ids.shared = (await store.save({ yaml: SHARED_YAML, userId: "user-owner" })).id;
    ids.schedule = (await store.save({ yaml: SHARED_SCHEDULE_YAML, userId: "user-owner" })).id;
    for (const [key, yaml] of [
      ["aliasedSchedule", ALIASED_SCHEDULE_YAML],
      ["aliasedTimezone", ALIASED_TIMEZONE_YAML],
      ["aliasedConnection", ALIASED_CONNECTION_YAML],
      ["quoted", QUOTED_EVENT_YAML],
      ["soleEvent", SOLE_ANCHORED_EVENT_YAML],
      ["multiAnchored", MULTI_ANCHORED_EVENT_YAML],
    ] as const) {
      ids[key] = (await store.save({ yaml, userId: "user-owner" })).id;
    }
    for (const yaml of ALIASED_EVENT_YAMLS) {
      aliasedEvents.push((await store.save({ yaml, userId: "user-owner" })).id);
    }
  });

  const dashboardFor = (userId: string | null) =>
    new TriggerDashboard(database, authFor(userId), acceptingAgentValidator());

  /** Every response a signed-in viewer can ask for, as the JSON the browser would receive. */
  async function responses(userId: string | null) {
    const dashboard = dashboardFor(userId);
    const read = (promise: Promise<unknown>) => promise.then((value) => JSON.stringify(value));
    return {
      snapshot: await read(dashboard.snapshot(request(), "acme")),
      page: await read(dashboard.triggerPage(request(), "acme", {})),
      read: await read(dashboard.readSnapshot(request(), "acme", ids.agent)),
      steps: await read(dashboard.triggerSteps(request(), "acme", ids.steps)),
    };
  }

  it.each(["owner", "admin"] as const)(
    "gives %s the configuration and the editor",
    async (role) => {
      const user = `user-${role}`;
      const shown = await responses(user);
      for (const view of [shown.snapshot, shown.page, shown.read]) {
        expect(view).toContain(SENTINEL.caller);
        expect(view).toContain(SENTINEL.prompt);
        expect(view).toContain(SENTINEL.env);
      }
      expect(shown.steps).toContain(SENTINEL.script);
      expect(shown.steps).toContain(SENTINEL.condition);
      const editor = JSON.stringify(
        await dashboardFor(user).editorSnapshot(request(), "acme", ids.agent),
      );
      expect(editor).toContain(SENTINEL.caller);
      expect(editor).toContain(SENTINEL.env);
    },
  );

  it("gives a member a summary and none of the configuration", async () => {
    const shown = await responses("user-member");
    for (const [name, view] of Object.entries(shown)) {
      for (const secret of Object.values(SENTINEL)) {
        expect(view, `${name} leaks ${secret}`).not.toContain(secret);
      }
      expect(view).not.toContain('"yaml"');
      expect(view).not.toContain('"draft"');
    }
    expect(shown.read).toContain("sentinel-agent");
    expect(shown.read).toContain(TEST_DAEMON_SLUG);
    expect(shown.snapshot).toContain("sentinel-steps");
  });

  it("keeps the step ids, kinds and agents for a member, without text or conditions", async () => {
    const view = await dashboardFor("user-member").triggerSteps(request(), "acme", ids.steps);
    expect(view).toStrictEqual({
      status: "ready",
      redacted: true,
      daemon: TEST_DAEMON_SLUG,
      cwd: "/workspace",
      steps: [
        { id: "plan", kind: "agent", condition: null, agent: "codex", text: null },
        { id: "check", kind: "script", condition: null, agent: null, text: null },
      ],
    });
  });

  it("gives a manager who asks for the redacted steps the same view a member gets", async () => {
    const owner = dashboardFor("user-owner");
    const redacted = await owner.triggerSteps(request(), "acme", ids.steps, { redacted: true });
    const member = await dashboardFor("user-member").triggerSteps(request(), "acme", ids.steps);
    expect(redacted).toStrictEqual(member);
    const full = await owner.triggerSteps(request(), "acme", ids.steps);
    expect(JSON.stringify(full)).toContain(SENTINEL.prompt);
  });

  it("labels a daemon, directory and model shared with env generically for a member", async () => {
    const member = dashboardFor("user-member");
    const [trigger] = (await member.readSnapshot(request(), "acme", ids.shared)).triggers;
    expect(trigger?.target).toStrictEqual({
      daemon: "Configured daemon",
      cwd: "Configured directory",
    });
    expect(trigger?.action).toStrictEqual({ kind: "agent", agent: "codex" });
    expect(JSON.stringify(trigger)).not.toContain(SENTINEL.model);
    expect(await member.triggerSteps(request(), "acme", ids.shared)).toStrictEqual({
      status: "ready",
      redacted: true,
      daemon: "Configured daemon",
      cwd: "Configured directory",
      steps: [{ id: "run", kind: "agent", condition: null, agent: "codex", text: null }],
    });

    const manager = dashboardFor("user-owner");
    const [full] = (await manager.readSnapshot(request(), "acme", ids.shared)).triggers;
    expect(full?.target).toStrictEqual({
      daemon: TEST_DAEMON_SLUG,
      cwd: `/workspace/${SENTINEL.model}`,
    });
    expect(JSON.stringify(full?.action)).toContain(SENTINEL.model);
  });

  it("gives a member the event kind alone when its schedule is shared with env", async () => {
    const summary = async (user: string, id: string) =>
      (await dashboardFor(user).readSnapshot(request(), "acme", id)).triggers[0]?.eventSummary;
    for (const id of [ids.schedule, ids.aliasedSchedule, ids.aliasedTimezone]) {
      expect(await summary("user-member", id)).toStrictEqual({ kind: "Schedule" });
      expect(await summary("user-owner", id)).toStrictEqual({
        kind: "Schedule",
        detail: "Every day at 08:15 (UTC)",
      });
    }
  });

  it("hides a connection that is an alias of an env value from a member", async () => {
    const summary = async (user: string) =>
      (await dashboardFor(user).readSnapshot(request(), "acme", ids.aliasedConnection)).triggers[0]
        ?.eventSummary;
    expect(await summary("user-member")).toStrictEqual({ kind: "Slack mention" });
    expect(await summary("user-owner")).toStrictEqual({
      kind: "Slack mention",
      detail: "acme-slack",
    });
  });

  it("never shows a member a value that an event key aliases or anchors", async () => {
    expect(aliasedEvents).toHaveLength(ALIASED_EVENT_YAMLS.length);
    for (const id of aliasedEvents) {
      const shown = JSON.stringify(
        await dashboardFor("user-member").readSnapshot(request(), "acme", id),
      );
      expect(shown).not.toContain("internal.customer");
    }
  });

  it("keeps a sole event key that env reuses from a member, and shows it to a manager", async () => {
    const view = async (user: string) =>
      (await dashboardFor(user).readSnapshot(request(), "acme", ids.soleEvent)).triggers[0];
    const member = JSON.stringify(await view("user-member"));
    expect(member).not.toContain("schedule.tick");
    expect(member).not.toContain("Schedule");
    expect(member).not.toContain("08:15");
    expect(await view("user-member")).toMatchObject({
      event: "configured.event",
      provider: "configured",
      eventSummary: { kind: "Configured event" },
    });
    expect(await view("user-owner")).toMatchObject({
      event: "schedule.tick",
      provider: "schedule",
      eventSummary: { kind: "Schedule", detail: "Every day at 08:15 (UTC)" },
    });
  });

  it("tells only a member that a reused first event key is configured", async () => {
    const view = async (user: string) =>
      (await dashboardFor(user).readSnapshot(request(), "acme", ids.multiAnchored)).triggers[0];
    expect(await view("user-member")).toMatchObject({
      event: "configured.event",
      provider: "configured",
      eventSummary: { kind: "Configured event" },
    });
    const manager = await view("user-owner");
    expect(manager).toMatchObject({ event: "manual.run", provider: "manual" });
    expect(manager?.eventSummary.kind).not.toBe("Configured event");
  });

  it("reads a quoted event key from the parsed document", async () => {
    const page = await dashboardFor("user-member").readSnapshot(request(), "acme", ids.quoted);
    expect(page.triggers[0]).toMatchObject({ event: "schedule.tick", provider: "schedule" });
  });

  it("describes the trigger to a member without naming who may start it", async () => {
    const page = await dashboardFor("user-member").readSnapshot(request(), "acme", ids.agent);
    const manager = await dashboardFor("user-owner").readSnapshot(request(), "acme", ids.agent);
    expect(manager.triggers[0]?.description).toContain(SENTINEL.caller);
    expect(page.triggers[0]?.description).toEqual(expect.stringContaining("manual"));
    expect(page.triggers[0]?.description).not.toContain(SENTINEL.caller);
  });

  it("refuses the editor to a member", async () => {
    await expect(
      dashboardFor("user-member").editorSnapshot(request(), "acme", ids.agent),
    ).rejects.toSatisfy(
      (error) => error instanceof ProjectCommandError && error.code === "forbidden",
    );
  });

  it("refuses every view to someone outside the organization or signed out", async () => {
    for (const user of ["outsider", null]) {
      const dashboard = dashboardFor(user);
      for (const call of [
        () => dashboard.snapshot(request(), "acme"),
        () => dashboard.triggerPage(request(), "acme", {}),
        () => dashboard.readSnapshot(request(), "acme", ids.agent),
        () => dashboard.editorSnapshot(request(), "acme", ids.agent),
        () => dashboard.triggerSteps(request(), "acme", ids.steps),
      ]) {
        await expect(call()).rejects.toThrow();
      }
    }
  });
});

const LEGACY_HUB = `
environments:
  runner: { kind: daemon, daemon: devbox, cwd: /workspace }
agents:
  codex: { provider: codex, model: gpt-5.6-sol }
`;

const legacyStep = (id: string, prompt: string) => `  - id: ${id}
    environment: runner
    max_runtime: 1h
    idle_timeout: 10m
    agent: codex
    prompt: [{ text: ${prompt} }]
`;

describe("a migrated multi-step trigger by role", async () => {
  const database = await createTestDatabase({
    memberships: MEMBERSHIPS,
    organizationIds: ["org-1"],
  });

  beforeAll(async () => {
    const project = await database.createProject({
      organizationId: "org-1",
      name: "legacy",
      slug: "legacy",
      createdByUserId: null,
    });
    const bundle = compileHubBundle([
      { path: ".paseo/hub.yml", content: LEGACY_HUB },
      {
        path: ".paseo/workflows/route.yml",
        content: `name: route\non: manual.run\nmax_runtime: 2h\nfilters: { from_users: [${SENTINEL.caller}] }\nsteps:\n${legacyStep("classify", SENTINEL.prompt)}${legacyStep("work", "later")}`,
      },
    ]);
    const revision = await database.insertProjectConfigurationRevision({
      projectId: project.id,
      sourceKind: "manual",
      sourceEvidence: {
        kind: "manual",
        bundle: { authoredHash: bundle.authoredHash, files: bundle.files },
      },
      normalizedConfiguration: bundle.configuration,
      contentHash: bundle.authoredHash,
    });
    await database.activateProjectConfigurationRevision(project.id, revision.id, []);
    await migrateLegacyProjectTriggers(database);
  });

  const snapshotFor = async (userId: string) => {
    const dashboard = new TriggerDashboard(database, authFor(userId), acceptingAgentValidator());
    const snapshot = await dashboard.snapshot(request(), "acme");
    return { snapshot, json: JSON.stringify(snapshot) };
  };

  it("shows the conversion blockers to a manager and no one else", async () => {
    const manager = await snapshotFor("user-admin");
    expect(manager.snapshot.triggers[0]?.format).toBe("legacy_multistep");
    expect(manager.json).toContain("trigger has multiple steps");
    expect(manager.json).toContain(SENTINEL.prompt);

    const member = await snapshotFor("user-member");
    expect(member.snapshot.triggers[0]?.format).toBe("legacy_multistep");
    expect(member.json).not.toContain("trigger has multiple steps");
    expect(member.json).not.toContain(SENTINEL.prompt);
    expect(member.json).not.toContain(SENTINEL.caller);
    expect(member.json).not.toContain('"yaml"');
  });
});
