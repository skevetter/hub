import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "vitest";
import { createDatabase } from "../db/pg.js";
import { embeddedDatabaseRuntime, type DatabaseRuntimeBundle } from "../db/runtime/index.js";
import { OrganizationApiKeys } from "./api-keys.js";

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

it("finishes a demotion that overlaps enrollment issuance for the same key in PGlite", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hub-api-key-lock-"));
  const bundle: DatabaseRuntimeBundle = await embeddedDatabaseRuntime(directory);
  cleanup = async () => {
    await bundle.runtime.close();
    await rm(directory, { recursive: true, force: true });
  };
  await bundle.runtime.migrate();
  await bundle.runtime.query(
    `insert into organization (id, name, slug) values ('org', 'Org', 'org')`,
  );
  await bundle.runtime.query(
    `insert into "user" (id, name, email, email_verified) values ('creator', 'C', 'c@example.test', true)`,
  );
  const keys = new OrganizationApiKeys(bundle.runtime, bundle.locks);
  const created = await keys.create({
    organizationId: "org",
    createdByUserId: "creator",
    name: "Key",
    scopes: ["daemons:enroll"],
  });
  const database = createDatabase(bundle.runtime, bundle.locks);

  // The request that issues the token is its own async chain, outside the demotion's transaction.
  let startIssuance!: () => void;
  const issuance = new Promise<void>((resolve) => {
    startIssuance = resolve;
  }).then(() =>
    database.issueEnrollmentToken({
      id: randomUUID(),
      verifier: `verifier-${randomUUID()}`,
      organizationId: "org",
      issuedByApiKeyId: created.summary.id,
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
    }),
  );
  await bundle.runtime.transaction(async (client) => {
    startIssuance();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await keys.revokeForCreator("org", "creator", client);
  });

  assert.equal(await issuance, false);
}, 20_000);
