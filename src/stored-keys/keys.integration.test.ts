import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { createKeyCipher } from "./cipher.js";
import { storedKeyInputSchema } from "./input.js";
import { createStoredKeys } from "./keys.js";

const ORGANIZATION = "org-keys";
const SECRET = "test-secrets-key-with-at-least-32-characters";
const VALUE = "sk_live_0123456789";
const API = new URL("https://api.example.com/v1/things");

async function setup() {
  const database = await createTestDatabase({ organizationIds: [ORGANIZATION] });
  const runtime = testDatabaseRuntime(database);
  const project = await database.createProject({
    organizationId: ORGANIZATION,
    name: "Keys",
    slug: "keys",
    createdByUserId: null,
  });
  const keys = createStoredKeys(database, createKeyCipher(SECRET));
  const save = (hosts = ["api.example.com"]) =>
    keys.save(ORGANIZATION, { name: "example", hosts, value: VALUE }, new Date());
  return { database, runtime, projectId: project.id, keys, save };
}

describe("stored keys", () => {
  it("keeps only an encrypted value and lists none of it", async () => {
    const f = await setup();
    await f.save();
    const { rows } = await f.runtime.query("select * from stored_keys");
    assert.equal(rows.length, 1);
    assert.ok(!JSON.stringify(rows).includes(VALUE));
    const listed = await f.database.storedKeys.list(ORGANIZATION);
    assert.deepEqual(
      listed.map(({ name, hosts }) => ({ name, hosts })),
      [{ name: "example", hosts: ["api.example.com"] }],
    );
    assert.equal(await f.keys.reveal(f.projectId, "example", API), VALUE);
  });

  it("refuses every host but the saved ones, and plain http", async () => {
    const f = await setup();
    await f.save();
    for (const url of [
      "https://attacker.test/",
      "https://api.example.com.attacker.test/",
      "https://api.example.com:8443/",
      "http://api.example.com/",
    ]) {
      await assert.rejects(f.keys.reveal(f.projectId, "example", new URL(url)), /may not be sent/u);
    }
  });

  it("does not open a value whose hosts were changed in the database", async () => {
    const f = await setup();
    await f.save();
    await f.runtime.query(`update stored_keys set hosts = '["attacker.test"]'::jsonb`);
    await assert.rejects(
      f.keys.reveal(f.projectId, "example", new URL("https://attacker.test/")),
      /save it again/u,
    );
  });

  it("replaces a key of the same name and forgets a deleted one", async () => {
    const f = await setup();
    await f.save();
    await f.save(["other.example.com"]);
    await assert.rejects(f.keys.reveal(f.projectId, "example", API), /may not be sent/u);
    await f.database.storedKeys.remove(ORGANIZATION, "example");
    await assert.rejects(f.keys.reveal(f.projectId, "example", API), /no stored key/u);
  });

  it("needs a secrets key to save, and the same one to read", async () => {
    const f = await setup();
    await f.save();
    const off = createStoredKeys(f.database, undefined);
    assert.equal(off.available, false);
    await assert.rejects(
      off.save(ORGANIZATION, { name: "a", hosts: ["a.test"], value: VALUE }, new Date()),
      /PASEO_HUB_SECRETS_KEY/u,
    );
    const rotated = createStoredKeys(f.database, createKeyCipher(`${SECRET}-rotated`));
    await assert.rejects(rotated.reveal(f.projectId, "example", API), /save it again/u);
    assert.throws(() => createKeyCipher("short"), /at least 32/u);
  });

  it("accepts only bare hosts and one-line values", () => {
    const valid = { name: "a-b", hosts: ["API.example.com", "example.com:8443"], value: VALUE };
    assert.deepEqual(storedKeyInputSchema.parse(valid).hosts, [
      "api.example.com",
      "example.com:8443",
    ]);
    for (const bad of [
      { hosts: ["https://example.com"] },
      { hosts: ["example.com/path"] },
      { hosts: ["user@example.com"] },
      { hosts: [] },
      { value: "two\nlines-long" },
      { value: "short" },
      { name: "Upper" },
    ]) {
      assert.equal(storedKeyInputSchema.safeParse({ ...valid, ...bad }).success, false);
    }
  });
});
