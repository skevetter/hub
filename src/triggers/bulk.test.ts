import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { acceptingAgentValidator } from "../test-utils/agent-validator.js";
import { enrollTestDaemon, TEST_DAEMON_SLUG } from "../test-utils/project-configuration.js";
import { runTriggerBulkAction } from "./bulk.js";
import { OrganizationTriggerStore } from "./store.js";

const ORGANIZATION = "org-1";

function yaml(name: string, enabled: boolean) {
  return `# keep me
name: ${name}
enabled: ${String(enabled)}
on:
  manual.run: {}
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Run it
`;
}

async function setup() {
  const database = await createTestDatabase({
    memberships: [
      {
        userId: "owner-1",
        organizationId: ORGANIZATION,
        organizationSlug: "acme",
        organizationName: "acme",
        membershipId: "owner-1-membership",
        role: "owner",
      },
    ],
  });
  await enrollTestDaemon(database, ORGANIZATION);
  const store = new OrganizationTriggerStore(database, ORGANIZATION, acceptingAgentValidator());
  const on = await store.save({ yaml: yaml("on-one", true), userId: "owner-1" });
  const off = await store.save({ yaml: yaml("off-one", false), userId: "owner-1" });
  return { store, on, off };
}

async function enabledByName(store: OrganizationTriggerStore) {
  return Object.fromEntries((await store.list()).map(({ name, enabled }) => [name, enabled]));
}

describe("changing several triggers", () => {
  it("turns off what is on and leaves what is off", async () => {
    const { store, on } = await setup();

    const results = await runTriggerBulkAction(store, {
      action: "disable",
      targets: { names: ["on-one", "off-one", "nowhere", "on-one"] },
      userId: "owner-1",
    });

    assert.deepEqual(
      results.map(({ name, status }) => [name, status]),
      [
        ["on-one", "done"],
        ["off-one", "unchanged"],
        ["nowhere", "not_found"],
      ],
    );
    assert.deepEqual(await enabledByName(store), { "off-one": false, "on-one": false });
    const saved = await store.find(on.id);
    assert.ok(saved);
    const revision = await store.activeRevision(saved);
    assert.equal(revision.yaml, yaml("on-one", false));
  });

  it("turns triggers back on by id", async () => {
    const { store, off } = await setup();

    const results = await runTriggerBulkAction(store, {
      action: "enable",
      targets: { ids: [off.id] },
      userId: "owner-1",
    });

    assert.deepEqual(results, [{ id: off.id, name: "off-one", status: "done", message: null }]);
    assert.deepEqual(await enabledByName(store), { "off-one": true, "on-one": true });
  });

  it("deletes each one it can and says which it could not", async () => {
    const { store, on } = await setup();
    const missing = "00000000-0000-4000-8000-000000000000";

    const results = await runTriggerBulkAction(store, {
      action: "delete",
      targets: { ids: [missing, on.id] },
      userId: "owner-1",
    });

    assert.deepEqual(
      results.map(({ status }) => status),
      ["not_found", "done"],
    );
    assert.deepEqual(await enabledByName(store), { "off-one": false });
  });
});
