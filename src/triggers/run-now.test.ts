import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHubApplication } from "../app.js";
import type { AuthServer } from "../auth/server.js";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { logger } from "../logger.js";
import { unlimitedEntitlementsFor } from "../entitlements/test-utils.js";
import { acceptingAgentValidator } from "../test-utils/agent-validator.js";
import { enrollTestDaemon, TEST_DAEMON_SLUG } from "../test-utils/project-configuration.js";
import { TriggerDashboard, type TriggerDashboardOptions } from "./dashboard.js";
import { createManualRunProvider } from "./manual/provider.js";
import { OrganizationTriggerStore } from "./store.js";
import { migrateMergedWorkflows } from "./test-utils/merged-workflows.js";

const { getRequest, setResponseStatus, getApplication } = vi.hoisted(() => ({
  getRequest: vi.fn(() => new Request("https://hub.test", { method: "POST" })),
  setResponseStatus: vi.fn(),
  getApplication: vi.fn<() => Promise<{ triggerDashboard: TriggerDashboard }>>(),
}));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => ({
    validator: () => ({
      handler: (_rpc: unknown, handler: unknown) => ({ __executeServer: handler }),
    }),
  }),
}));
vi.mock("@tanstack/react-start/server", () => ({ getRequest, setResponseStatus }));
vi.mock("../server/runtime.js", () => ({ getApplication }));

type RunHandler = (request: { data: object }) => Promise<unknown>;
let runManualTrigger: RunHandler;

function isRunHandler(value: unknown): value is RunHandler {
  return typeof value === "function";
}

beforeAll(async () => {
  const split = "./functions.ts?tss-serverfn-split";
  const loaded: unknown = await import(split);
  if (typeof loaded !== "object" || loaded === null) throw new Error("Missing Start handlers");
  const handler: unknown = Reflect.get(loaded, "runManualTrigger_createServerFn_handler");
  if (!isRunHandler(handler)) throw new Error("Missing Run now server handler");
  runManualTrigger = handler;
});

const memberId = "member-1";
const organizationId = "org-1";
const email = "member@example.test";
const validator = acceptingAgentValidator();

function accountAuth(userId: string, accountEmail: string): AuthServer {
  return {
    handle: async () => new Response(),
    resources: async () => {
      throw new Error("unused");
    },
    resolveOrganizationAccess: async () => {
      throw new Error("unused");
    },
    resolveAccount: async () => ({
      account: { id: userId, name: "Member", email: accountEmail },
      session: { id: "session-1", activeOrganizationId: organizationId },
      isInstanceOperator: false,
    }),
    rejectCookieMutation: () => undefined,
    close: async () => {},
  };
}

async function harness(role: "owner" | "admin" | "member" = "member") {
  const database = await createTestDatabase({
    organizationIds: ["org-2"],
    memberships: [
      {
        userId: memberId,
        organizationId,
        organizationSlug: "acme",
        organizationName: "Acme",
        membershipId: "membership-1",
        role,
      },
    ],
  });
  const application = createHubApplication({
    database,
    publicApi: { status: "unavailable" },
    entitlements: unlimitedEntitlementsFor(database),
  });
  return { database, application };
}

function triggerYaml(options: {
  actor?: string;
  script?: boolean;
  scheduled?: boolean;
  required?: boolean;
  filtered?: boolean;
  alsoNames?: string[];
  asks?: boolean;
  limited?: boolean;
}) {
  const event = options.scheduled
    ? "  schedule.tick:\n    recurrence: { start: '2099-01-01T00:00:00', rule: FREQ=DAILY, timezone: UTC }"
    : `  manual.run:\n    filters: { from_users: [${[options.actor ?? "*", ...(options.alsoNames ?? [])].map((name) => JSON.stringify(name)).join(", ")}]${options.filtered ? ", inputs: { mode: prod }" : ""} }`;
  const action = options.script
    ? "  script: printf ok"
    : `  agent: { provider: codex, mode: full-access }\n  prompt: ${options.asks ? "'Do ${{ paseo.prompt }}'" : "Run it"}`;
  const mode = options.filtered ? "\n  mode: { type: string, default: dev }" : "";
  const limits = options.limited ? "limits: { daily_runs: 1 }\n" : "";
  return `name: manual-task\n${limits}on:\n${event}\ninputs:\n  count: { type: number${options.required ? ", required: true" : ""} }${mode}\nrun:\n  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }\n${action}\n`;
}

describe("Run now", () => {
  let hub: Awaited<ReturnType<typeof harness>>;
  let dashboard: TriggerDashboard;

  beforeEach(async () => {
    hub = await harness();
    useAccount(memberId, email);
    setResponseStatus.mockClear();
    await hub.application.hub.start();
  });

  afterEach(async () => {
    await hub.application.hub.stop();
  });

  function useAccount(userId: string, accountEmail: string, options?: TriggerDashboardOptions) {
    const triggerDashboard = new TriggerDashboard(
      hub.database,
      accountAuth(userId, accountEmail),
      validator,
      {
        dispatchManualRun: hub.application.hub.dispatchManualRun,
        ...options,
      },
    );
    getApplication.mockResolvedValue({ triggerDashboard });
    dashboard = triggerDashboard;
  }

  async function runNow(triggerId: string) {
    const snapshot = await dashboard.snapshot(new Request("https://hub.test"), "acme");
    return snapshot.triggers.find(({ id }) => id === triggerId)?.runNow;
  }

  async function save(options: Parameters<typeof triggerYaml>[0] & { organization?: string } = {}) {
    const org = options.organization ?? organizationId;
    await enrollTestDaemon(hub.database, org);
    return new OrganizationTriggerStore(hub.database, org, validator).save({
      yaml: triggerYaml(options),
      userId: memberId,
    });
  }

  function run(triggerId: string, data: { deliveryKey?: string; input?: unknown } = {}) {
    return runManualTrigger({
      data: { organizationSlug: "acme", triggerId, deliveryKey: randomUUID(), ...data },
    });
  }

  it.each([
    [true, false],
    [true, true],
    [false, false],
    [false, true],
  ])("checks browser email when mail is %s and verification is %s", async (mail, verified) => {
    const query = vi
      .fn<NonNullable<TriggerDashboardOptions["databaseQuery"]>["query"]>()
      .mockResolvedValue({
        rows: [{ email_verified: verified }],
        rowCount: 1,
      });
    useAccount(memberId, email, {
      verifiedActorEmailRequired: mail,
      databaseQuery: { query },
    });
    const trigger = await save({ actor: email });
    const deliveryKey = randomUUID();
    const result = await run(trigger.id, { deliveryKey });
    const hash = createHash("sha256")
      .update(
        [organizationId, trigger.runtimeProjectId, deliveryKey, memberId]
          .map((part) => JSON.stringify(part))
          .join(":"),
      )
      .digest("base64url");
    const receipt = await hub.database.findProviderEventReceiptByDeliveryId(
      `browser-manual-${hash}`,
      organizationId,
    );
    expect(query).toHaveBeenCalledTimes(mail ? 1 : 0);
    if (mail)
      expect(query).toHaveBeenCalledWith(expect.stringContaining("email_verified"), [
        memberId,
        email,
      ]);
    if (mail && !verified) {
      expect(result).toStrictEqual({
        status: "error",
        error: {
          code: "actor_forbidden",
          message: "Your email isn't verified, so Hub can't start this run.",
        },
      });
      expect(setResponseStatus).toHaveBeenCalledWith(403);
      expect(receipt).toBeUndefined();
    } else {
      expect(result).toMatchObject({ status: "ok" });
      expect(receipt).toBeDefined();
    }
  });

  it.each([
    ["*", email],
    [email, email],
    [email, "MEMBER@Example.Test"],
  ])("allows %s for %s and attributes one run per delivery", async (actor, accountEmail) => {
    useAccount(memberId, accountEmail);
    const trigger = await save({ actor });
    const deliveryKey = randomUUID();
    const result = await run(trigger.id, { deliveryKey });
    const duplicate = await run(trigger.id, { deliveryKey });
    const runs = await hub.database.listTriggerRunsForProject(trigger.runtimeProjectId, 10);
    expect(runs).toHaveLength(1);
    const runId = runs[0]!.id;
    expect(result).toStrictEqual({ status: "ok", data: { runId } });
    expect(duplicate).toStrictEqual(result);
    expect(await hub.database.findTriggerRunForOrganization(organizationId, runId)).toMatchObject({
      startedByUserId: memberId,
      triggerContext: { event: { manual: { actor: email } } },
    });
  });

  const count = { name: "count", type: "number", required: false };

  it.each([
    ["an allowed caller", {}, { eligible: true, form: { inputs: [count], prompt: false } }],
    ["a caller outside the allowlist", { actor: "someone-else" }, "actor_forbidden"],
    ["a script workflow", { actor: "script-key", script: true }, "key_actor_required"],
  ] as const)(
    "shows the same Run now outcome as dispatch for %s",
    async (_label, options, expected) => {
      const trigger = await save(options);
      const shown = await runNow(trigger.id);
      const result = await run(trigger.id);
      expect(shown).toStrictEqual(
        typeof expected === "string" ? { eligible: false, reason: expected } : expected,
      );
      if (typeof expected === "string") {
        expect(result).toMatchObject({ status: "error", error: { code: expected } });
        expect(await hub.database.listTriggerRunsForProject(trigger.runtimeProjectId, 10)).toEqual(
          [],
        );
      } else {
        expect(result).toMatchObject({ status: "ok" });
      }
    },
  );

  it.each([
    ["a required input without a default", { required: true }, { count: 3 }, "invalid_input"],
    [
      "a default that fails the input filters",
      { filtered: true },
      { mode: "prod" },
      "invalid_input",
    ],
  ] as const)(
    "offers the form for %s, and starts with what it sends",
    async (_label, options, input, refusedWithout) => {
      const trigger = await save(options);
      expect(await runNow(trigger.id)).toMatchObject({ eligible: true });
      expect(await run(trigger.id)).toMatchObject({
        status: "error",
        error: { code: refusedWithout },
      });
      expect(await run(trigger.id, { input })).toMatchObject({ status: "ok" });
    },
  );

  it("asks for inputs in the order they were declared", async () => {
    const trigger = await save({ filtered: true });
    // Stored as jsonb, `mode` would come back before `count`.
    const shown = await runNow(trigger.id);
    expect(shown?.eligible === true && shown.form?.inputs.map(({ name }) => name)).toStrictEqual([
      "count",
      "mode",
    ]);
  });

  it("asks for a prompt only when a step reads it", async () => {
    const trigger = await save({ asks: true });
    expect(await runNow(trigger.id)).toMatchObject({ form: { prompt: true } });
    expect(await run(trigger.id, { input: { message: "the docs" } })).toMatchObject({
      status: "ok",
    });
  });

  it("says an unverified email cannot run, without exposing the allowlist", async () => {
    const query = vi
      .fn<NonNullable<TriggerDashboardOptions["databaseQuery"]>["query"]>()
      .mockResolvedValue({ rows: [{ email_verified: false }], rowCount: 1 });
    useAccount(memberId, email, { verifiedActorEmailRequired: true, databaseQuery: { query } });
    const trigger = await save({ actor: email });
    const shown = await runNow(trigger.id);
    expect(shown).toStrictEqual({ eligible: false, reason: "unverified_email" });
    expect(JSON.stringify(shown)).not.toContain(email);
  });

  it("keeps the trigger list when the active configuration cannot be read", async () => {
    const trigger = await save();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const read = vi
      .spyOn(hub.database, "findActiveProjectConfiguration")
      .mockRejectedValue(new Error("database down"));
    try {
      expect(await runNow(trigger.id)).toBeNull();
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      read.mockRestore();
      warn.mockRestore();
    }
  });

  it("keeps the trigger list when the mail verification lookup fails", async () => {
    const query = vi
      .fn<NonNullable<TriggerDashboardOptions["databaseQuery"]>["query"]>()
      .mockRejectedValue(new Error("database down"));
    useAccount(memberId, email, { verifiedActorEmailRequired: true, databaseQuery: { query } });
    const trigger = await save({ actor: email });
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      expect(await runNow(trigger.id)).toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves Run now undecided for a trigger that is off or not manual", async () => {
    const trigger = await save({ scheduled: true });
    expect(await runNow(trigger.id)).toBeNull();
  });

  describe("a workflow renamed when projects were merged", () => {
    async function runNames(projectId: string) {
      const runs = await hub.database.listTriggerRunsForProject(projectId, 10);
      return runs.map((entry) => entry.configuredTriggerName);
    }

    it("is runnable, and the run lands on that trigger and no other", async () => {
      const { plain, renamed } = await migrateMergedWorkflows(hub.database, organizationId);
      expect(renamed.format).toBe("legacy_multistep");
      expect(await runNow(renamed.id)).toStrictEqual({ eligible: true });
      expect(await run(renamed.id)).toMatchObject({ status: "ok" });
      expect(await runNames(renamed.runtimeProjectId)).toStrictEqual(["request"]);
      expect(await runNames(plain.runtimeProjectId)).toStrictEqual([]);
    });

    it("keeps the trigger whose page name equals the other's compiled name on its own project", async () => {
      const { plain, renamed } = await migrateMergedWorkflows(hub.database, organizationId);
      expect(await run(plain.id)).toMatchObject({ status: "ok" });
      expect(await runNames(plain.runtimeProjectId)).toStrictEqual(["request"]);
      expect(await runNames(renamed.runtimeProjectId)).toStrictEqual([]);
    });
  });

  it.each([
    [{ actor: "someone-else" }, "actor_forbidden", "This trigger doesn't allow your account."],
    [
      { actor: "script-key", script: true },
      "key_actor_required",
      "This trigger runs a script. Only an owner or admin it names by email can run it here.",
    ],
  ] as const)("denies unauthorized runs for %j", async (options, code, message) => {
    const trigger = await save(options);
    expect(await run(trigger.id)).toStrictEqual({ status: "error", error: { code, message } });
    expect(setResponseStatus).toHaveBeenCalledWith(403);
    expect(await hub.database.listTriggerRunsForProject(trigger.runtimeProjectId, 10)).toEqual([]);
  });

  it.each(["other organization", "scheduled trigger", "non-member"])(
    "returns not found for %s",
    async (reason) => {
      const organization = reason === "other organization" ? "org-2" : organizationId;
      const trigger = await save({ organization, scheduled: reason === "scheduled trigger" });
      if (reason === "non-member") useAccount("outsider", email);
      expect(await run(trigger.id)).toStrictEqual({
        status: "error",
        error: { code: "trigger_not_found", message: "This trigger is unavailable." },
      });
      expect(setResponseStatus).toHaveBeenCalledWith(404);
    },
  );

  it("returns issues for invalid typed input without creating a run", async () => {
    const trigger = await save();
    expect(await run(trigger.id, { input: { count: "many" } })).toStrictEqual({
      status: "error",
      error: {
        code: "invalid_input",
        message: "input count must be a number",
        issues: [{ path: ["input", "count"], message: "input count must be a number" }],
      },
    });
    expect(setResponseStatus).toHaveBeenCalledWith(422);
    expect(await hub.database.listTriggerRunsForProject(trigger.runtimeProjectId, 10)).toEqual([]);
  });

  it("says which limit refused a click and names the run it recorded", async () => {
    const trigger = await save({ limited: true });
    expect(await run(trigger.id)).toMatchObject({ status: "ok" });
    const refused = await run(trigger.id);
    const runs = await hub.database.listTriggerRunsForProject(trigger.runtimeProjectId, 10);
    expect(refused).toMatchObject({
      status: "error",
      error: {
        code: "invalid_input",
        message: "Not started: manual-task reached its limit of 1 run in 24 hours",
        runId: runs.find(({ outcome }) => outcome === "rejected")?.id,
      },
    });
  });

  it.each([
    [email, "cli-credential", email, true],
    [email, "cli-credential", null, false],
    [email, "api-key", email, false],
    [email, undefined, null, false],
    ["legacy-actor", undefined, null, true],
  ] as const)(
    "authorizes persisted actor %s with %s authentication bound to %s",
    async (actor, kind, boundActor, allowed) => {
      const trigger = await save({ actor });
      const projectId = trigger.runtimeProjectId;
      const revision = await hub.database.findActiveProjectConfiguration(projectId);
      expect(revision).toBeDefined();
      const provider = createManualRunProvider((id) => hub.application.configurationForProject(id));
      const event = {
        providerEventReceiptId: randomUUID(),
        organizationId,
        projectId,
        configurationRevisionId: revision!.id,
        source: "manual.run",
        deliveryId: randomUUID(),
        receivedAt: new Date(),
        payload: {
          trigger: trigger.name,
          actor,
          input: "",
          ...(kind === undefined
            ? {}
            : { authenticatedBy: { kind, credentialId: "credential", boundActor } }),
        },
      };
      if (allowed) {
        await expect(provider.match(event)).resolves.toHaveLength(1);
        return;
      }
      await expect(provider.match(event)).rejects.toMatchObject({ code: "actor_forbidden" });
      await expect(
        provider.match({
          ...event,
          manualRetryAuthorization: {
            actor: email,
            authenticatedBy: { kind: "browser-session", credentialId: memberId, boundActor: null },
          },
        }),
      ).rejects.toMatchObject({ code: "actor_forbidden" });
    },
  );

  describe("a script trigger", () => {
    const refusedByName = { eligible: false, reason: "key_actor_required" };

    function useSignedIn(verified: boolean, address = email) {
      const query = vi
        .fn<NonNullable<TriggerDashboardOptions["databaseQuery"]>["query"]>()
        .mockResolvedValue({ rows: [{ email_verified: verified }], rowCount: 1 });
      const reruns = hub.application.hub.runReruns;
      useAccount(memberId, address, {
        databaseQuery: { query },
        ...(reruns === null ? {} : { runReruns: reruns }),
      });
    }

    async function become(role: "owner" | "admin" | "member") {
      await hub.application.hub.stop();
      hub = await harness(role);
      await hub.application.hub.start();
    }

    async function attempt(actor: string) {
      const trigger = await save({ actor, script: true });
      const shown = await runNow(trigger.id);
      const result = await run(trigger.id);
      const runs = await hub.database.listTriggerRunsForProject(trigger.runtimeProjectId, 10);
      return { shown, result, runs: runs.length };
    }

    function expectRefused(outcome: Awaited<ReturnType<typeof attempt>>, reason: string) {
      expect(outcome.shown).toStrictEqual({ eligible: false, reason });
      expect(outcome.result).toMatchObject({ status: "error" });
      expect(outcome.runs).toBe(0);
    }

    it.each(["owner", "admin"] as const)("runs for a verified %s it names", async (role) => {
      await become(role);
      useSignedIn(true);
      const outcome = await attempt(email);
      expect(outcome.shown).toMatchObject({ eligible: true });
      expect(outcome.result).toMatchObject({ status: "ok" });
      expect(outcome.runs).toBe(1);
    });

    it.each(["owner", "admin"] as const)("refuses a %s it does not name", async (role) => {
      await become(role);
      useSignedIn(true);
      expectRefused(await attempt("someone-else"), "key_actor_required");
    });

    it("runs again only for those who could start it", async () => {
      await become("owner");
      useSignedIn(true);
      const trigger = await save({ actor: email, alsoNames: ["deploy-bot"], script: true });
      const started = await run(trigger.id);
      expect(started).toMatchObject({ status: "ok" });
      const [first] = await hub.database.listTriggerRunsForProject(trigger.runtimeProjectId, 10);
      assert.ok(first);
      await hub.database.failWorkflowRun(first.id, "failed", "boom");
      const check = async () =>
        dashboard.checkRerun(new Request("https://hub.test"), "acme", first.id);
      expect(await check()).toMatchObject({ status: "ready" });

      const blockedReason = async () =>
        (await dashboard.runDetail(new Request("https://hub.test"), "acme", first.id))?.rerunBlocked
          ?.reason;
      expect(await blockedReason()).toBeUndefined();

      // The same owner under an address the trigger does not name, though they started the run.
      useSignedIn(true, "other@example.test");
      expect(await check()).toStrictEqual({ status: "refused", reason: "not_allowed" });
      expect(await blockedReason()).toBe("Add your email to the allowed users to run it here.");
      useSignedIn(false);
      expect(await check()).toStrictEqual({ status: "refused", reason: "not_allowed" });
      expect(await blockedReason()).toBe(
        "Run again is unavailable because your email isn't verified.",
      );

      const manager = {
        organizationId,
        manager: true,
        canRead: () => true,
        manualIdentity: async () => undefined,
      };
      const as = (kind: "api-key" | "cli-credential", actor: string) => async () => ({
        actor,
        authenticatedBy: { kind, credentialId: "credential", boundActor: actor },
      });
      const { runReruns } = hub.application.hub;
      assert.ok(runReruns);
      const refused = { status: "refused", reason: "not_allowed" };
      // An unbound key, then a CLI login, then the key bound to the name the trigger allows.
      expect(await runReruns.check(manager, first.id)).toStrictEqual(refused);
      expect(
        await runReruns.check(
          { ...manager, userId: memberId, manualIdentity: as("cli-credential", email) },
          first.id,
        ),
      ).toStrictEqual(refused);
      expect(
        await runReruns.check(
          { ...manager, manualIdentity: as("api-key", "deploy-bot") },
          first.id,
        ),
      ).toMatchObject({ status: "ready" });
    });

    it("cannot be saved for a wildcard", async () => {
      await expect(save({ actor: "*", script: true })).rejects.toThrow("A wildcard or empty list");
    });

    it("refuses a member it names", async () => {
      useSignedIn(true);
      const outcome = await attempt(email);
      expect(outcome.shown).toStrictEqual(refusedByName);
      expectRefused(outcome, "key_actor_required");
    });

    it("refuses an unverified owner it names, and says why, without a mailer", async () => {
      await become("owner");
      useSignedIn(false);
      const outcome = await attempt(email);
      expectRefused(outcome, "unverified_email");
      expect(outcome.result).toMatchObject({
        error: { message: "Your email isn't verified, so Hub can't start this run." },
      });
    });

    it("refuses an owner it names when verification cannot be read at all", async () => {
      await become("owner");
      useAccount(memberId, email);
      expectRefused(await attempt(email), "unverified_email");
    });
  });
});
