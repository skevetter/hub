import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import type { DaemonAgentConfigurationValidator } from "../configuration/store.js";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import type { Database } from "../db/types.js";
import { mergeTriggerForm, projectTriggerForm, triggerFormErrors } from "./configuration/editor.js";
import { compileTriggerDocument, TriggerDocumentError } from "./configuration/index.js";
import { OrganizationTriggerStore } from "./store.js";

const LIST = "[devbox, laptop]";

const yaml = (daemon: string) => `name: manual-task
on:
  manual.run: {}
run:
  target: { daemon: ${daemon}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Handle it
  max_runtime: 1h
`;

/** Each daemon answers for itself: it accepts, refuses the model, or is not connected. */
function daemonsAnswering(
  answers: Readonly<Record<string, "offline" | "refuses">>,
): DaemonAgentConfigurationValidator {
  return {
    validateAgentConfiguration(daemonId) {
      if (answers[daemonId] === "offline") {
        return Promise.reject(new Error("daemon_not_connected"));
      }
      return Promise.resolve(
        answers[daemonId] === "refuses"
          ? { valid: false, issues: [{ path: ["model"], message: "Model is not available" }] }
          : { valid: true },
      );
    },
  };
}

async function enrolled() {
  const database = await createTestDatabase({ organizationIds: ["org"] });
  const ids = {
    devbox: await enroll(database, "devbox"),
    laptop: await enroll(database, "laptop"),
  };
  return { database, ids };
}

async function enroll(database: Database, slug: string): Promise<string> {
  const daemonId = randomUUID();
  const verifier = `verifier-${slug}`;
  await database.issueEnrollmentToken({
    id: randomUUID(),
    verifier,
    organizationId: "org",
    expiresAt: new Date(Date.now() + 60_000),
    consumedAt: null,
  });
  await database.enrollDaemon({
    daemonId,
    idempotencyKey: `key-${slug}`,
    suggestedSlug: slug,
    tokenVerifier: verifier,
    serverId: `server-${slug}`,
    daemonPublicKey: `public-key-${slug}`,
    credentialVerifier: `credential-${slug}`,
    permissions: ["hub.execute"],
    now: new Date(),
  });
  return daemonId;
}

async function refusal(attempt: Promise<unknown>): Promise<TriggerDocumentError> {
  const error = await attempt.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  assert.ok(error instanceof TriggerDocumentError, String(error));
  return error;
}

describe("a trigger target that lists daemons", () => {
  it("compiles one name as before, with no list", () => {
    const { environment } = compileTriggerDocument(yaml("devbox"));
    assert.deepEqual(environment, {
      name: "target",
      kind: "daemon",
      daemon: "devbox",
      cwd: "/workspace",
    });
  });

  it("compiles a list in order, keeping the first as the single target", () => {
    const { environment } = compileTriggerDocument(yaml(LIST));
    assert.deepEqual(environment, {
      name: "target",
      kind: "daemon",
      daemon: "devbox",
      daemons: [{ name: "devbox" }, { name: "laptop" }],
      cwd: "/workspace",
    });
  });

  it.each(["[]", "[devbox]", "[a, b, c, d, e, f]", "[devbox, devbox]"])("refuses %s", (daemon) => {
    assert.throws(() => compileTriggerDocument(yaml(daemon)), TriggerDocumentError);
  });

  it("stores the id of each listed daemon", async () => {
    const { database, ids } = await enrolled();
    const store = new OrganizationTriggerStore(database, "org", daemonsAnswering({}));

    const { resolved, warnings } = await store.validate(yaml(LIST));

    assert.deepEqual(warnings, []);
    assert.deepEqual(resolved.configuration.environments[0], {
      name: "target",
      kind: "daemon",
      daemon: "devbox",
      daemonId: ids.devbox,
      daemons: [
        { name: "devbox", daemonId: ids.devbox },
        { name: "laptop", daemonId: ids.laptop },
      ],
      cwd: "/workspace",
    });
  });

  it("marks an unknown name where it is written", async () => {
    const { database } = await enrolled();
    const store = new OrganizationTriggerStore(database, "org", daemonsAnswering({}));

    const error = await refusal(store.validate(yaml("[devbox, nowhere]")));

    assert.deepEqual(
      error.issues.map(({ path }) => path),
      [["run", "target", "daemon", 1]],
    );
  });

  it("refuses when any listed daemon refuses the agent, and says which", async () => {
    const { database, ids } = await enrolled();
    const answers = { [ids.laptop]: "refuses" as const };
    const store = new OrganizationTriggerStore(database, "org", daemonsAnswering(answers));

    const error = await refusal(store.validate(yaml(LIST)));

    assert.deepEqual(error.issues, [
      {
        path: ["run", "target", "daemon", 1],
        message:
          '"laptop" refuses run.agent.model: Model is not available (To let each daemon use its own, leave the model out: default model in the form.)',
      },
    ]);
  });

  it("saves with a warning when one is offline", async () => {
    const { database, ids } = await enrolled();
    const answers = { [ids.devbox]: "offline" as const };
    const store = new OrganizationTriggerStore(database, "org", daemonsAnswering(answers));

    const saved = await store.save({ yaml: yaml(LIST), userId: null });

    assert.deepEqual(saved.warnings, [
      "devbox is offline, so its agent settings were not checked.",
    ]);
  });

  it("refuses when every listed daemon is offline", async () => {
    const { database, ids } = await enrolled();
    const answers = { [ids.devbox]: "offline" as const, [ids.laptop]: "offline" as const };
    const store = new OrganizationTriggerStore(database, "org", daemonsAnswering(answers));

    const error = await refusal(store.save({ yaml: yaml(LIST), userId: null }));

    assert.match(error.message, /"devbox" is not connected/u);
  });
});

describe("the trigger form and a list of daemons", () => {
  const form = (daemon: string) => {
    const projection = projectTriggerForm(yaml(daemon));
    assert.equal(projection.status, "editable");
    return projection.status === "editable" ? projection.value : undefined;
  };

  it("reads the list as a first daemon and fallbacks", () => {
    const value = form(LIST);
    assert.equal(value?.daemon, "devbox");
    assert.deepEqual(value?.fallbackDaemons, ["laptop"]);
    assert.equal(form("devbox")?.fallbackDaemons, undefined);
  });

  it("writes a list for several and a plain name for one", () => {
    const one = form("devbox");
    assert.ok(one);
    const several = mergeTriggerForm(yaml("devbox"), { ...one, fallbackDaemons: ["laptop"] });
    assert.equal(several.status, "ok");
    const written = several.status === "ok" ? several.yaml : "";
    assert.deepEqual(compileTriggerDocument(written).authored.run?.target.daemon, [
      "devbox",
      "laptop",
    ]);

    const back = mergeTriggerForm(written, one);
    assert.equal(back.status, "ok");
    assert.equal(
      compileTriggerDocument(back.status === "ok" ? back.yaml : "").authored.run?.target.daemon,
      "devbox",
    );
  });

  it.each([
    [[""], /select a daemon/iu],
    [["devbox"], /only once/iu],
  ])("refuses fallbacks %j", (fallbackDaemons, expected) => {
    const value = form("devbox");
    assert.ok(value);
    assert.match(triggerFormErrors({ ...value, fallbackDaemons }).fallbackDaemons ?? "", expected);
  });
});
