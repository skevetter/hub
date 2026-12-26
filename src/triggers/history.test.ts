import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { createTestDatabase } from "../db/test-utils/embedded.js";
import { acceptingAgentValidator, catalogAgentValidator } from "../test-utils/agent-validator.js";
import { enrollTestDaemon, TEST_DAEMON_SLUG } from "../test-utils/project-configuration.js";
import { readTriggerHistory, restoreTriggerRevision, TriggerChangedError } from "./history.js";
import { lineDiff } from "./line-diff.js";
import { OrganizationTriggerStore } from "./store.js";

const ORGANIZATION = "org-1";

function yaml(prompt: string, enabled = true) {
  return `name: history
enabled: ${String(enabled)}
on:
  manual.run: {}
run:
  target: { daemon: ${TEST_DAEMON_SLUG}, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: ${prompt}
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
  const created = await store.save({ yaml: yaml("First"), userId: "owner-1" });
  await store.save({ triggerId: created.id, yaml: yaml("Second"), userId: null });
  const trigger = await store.save({
    triggerId: created.id,
    yaml: yaml("Second", false),
    userId: "owner-1",
  });
  return { database, store, trigger };
}

describe("a trigger's earlier versions", () => {
  it("lists them newest first with what each changed and what restoring would", async () => {
    const { database, store, trigger } = await setup();

    const { versions, olderBefore } = await readTriggerHistory(database, store, trigger);

    assert.deepEqual(
      versions.map(({ version, current }) => [version, current]),
      [
        [3, true],
        [2, false],
        [1, false],
      ],
    );
    assert.equal(olderBefore, null);
    assert.match(versions[0]?.changes ?? "", /- enabled: true\n\+ enabled: false/u);
    // The first version's document, with the trigger still off.
    assert.match(versions[2]?.restore ?? "", /- {3}prompt: Second\n\+ {3}prompt: First/u);
    assert.doesNotMatch(versions[2]?.restore ?? "", /\+ enabled/u);
    // Version two differs from the current document only in whether it is on.
    assert.equal(versions[1]?.restore, "");
  });

  it("restores a document as a new version and leaves the trigger off", async () => {
    const { database, store, trigger } = await setup();

    const restored = await restoreTriggerRevision(database, store, trigger, {
      version: 1,
      activeRevisionId: trigger.activeRevisionId ?? "",
      userId: "owner-1",
    });

    const revision = await store.activeRevision(restored);
    assert.equal(restored.enabled, false);
    assert.equal(revision.version, 4);
    assert.equal(revision.yaml, yaml("First", false));
  });

  it("says which version a restore brought back, and nothing for turning off", async () => {
    const { database, store, trigger } = await setup();
    const restored = await restoreTriggerRevision(database, store, trigger, {
      version: 1,
      activeRevisionId: trigger.activeRevisionId ?? "",
      userId: "owner-1",
    });

    const { versions } = await readTriggerHistory(database, store, restored);

    assert.deepEqual(
      versions.map(({ sameAs }) => sameAs),
      ["Same as version 1 apart from on or off.", null, null, null],
    );
    assert.equal(versions[2]?.savedBy, "a former member");
  });

  it("saves nothing when the trigger was saved since the history was read", async () => {
    const { database, store, trigger } = await setup();
    const { activeRevisionId } = await readTriggerHistory(database, store, trigger);
    const newer = await store.save({ triggerId: trigger.id, yaml: yaml("Third"), userId: null });

    await assert.rejects(
      restoreTriggerRevision(database, store, newer, {
        version: 1,
        activeRevisionId,
        userId: "owner-1",
      }),
      TriggerChangedError,
    );
    assert.equal((await store.activeRevision(newer)).version, 4);
  });

  it("saves nothing when current rules refuse the old document", async () => {
    const { database, store, trigger } = await setup();
    const moved = await store.save({
      triggerId: trigger.id,
      yaml: yaml("Third").replace("mode: full-access", "mode: read-only"),
      userId: null,
    });
    const strict = new OrganizationTriggerStore(database, ORGANIZATION, catalogAgentValidator({}));

    await assert.rejects(
      restoreTriggerRevision(database, strict, moved, {
        version: 1,
        activeRevisionId: moved.activeRevisionId ?? "",
        userId: "owner-1",
      }),
      /codex.*unavailable/u,
    );
    assert.equal((await strict.activeRevision(moved)).version, 4);
  });
});

describe("a line diff", () => {
  it("shows the keys a change sits under, however far up they are", () => {
    const tools = (last: string) =>
      `run:\n  agent:\n    disallowedTools:\n    - a\n    - b\n    - c\n    - d\n${last}`;

    assert.equal(
      lineDiff(tools(""), tools("    - e\n")),
      "  run:\n    agent:\n      disallowedTools:\n  …\n      - c\n      - d\n+     - e",
    );
  });

  it("is empty for the same document and elides what is far from a change", () => {
    assert.equal(lineDiff("a\nb\n", "a\nb\n"), "");
    assert.equal(
      lineDiff("1\n2\n3\n4\n5\n6\n7\n8\n9\n", "one\n2\n3\n4\n5\n6\n7\n8\nnine\n"),
      "- 1\n+ one\n  2\n  3\n  …\n  7\n  8\n- 9\n+ nine",
    );
  });
});
