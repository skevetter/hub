import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { createDatabasePublicOperationRepository } from "./database-adapter.js";
import { createPublicOperations } from "./index.js";
import type { PublicAuthorization } from "./types.js";

const scope = {
  organizationId: "org-1",
  credentialId: "credential-1",
  scopes: ["configuration:install" as const],
};
const apiKey: PublicAuthorization = { ...scope, kind: "apiKey" };
const cli: PublicAuthorization = { ...scope, kind: "cliCredential" };

async function operations() {
  const asked: string[] = [];
  const unused = () => Promise.reject(new Error("unused"));
  const repository = createDatabasePublicOperationRepository(await createTestDatabase());
  const api = createPublicOperations(repository, {
    triggerForOrganization: () => ({
      list: unused,
      validate: unused,
      install: unused,
      resume: unused,
      revisions: unused,
      bulk: ({ action }) => {
        asked.push(action);
        return Promise.resolve([]);
      },
    }),
    configurationForProject: () => {
      throw new Error("unused");
    },
    validateBundleForOrganization: unused,
    dispatchManualEvent: unused,
  });
  return { asked, api };
}

describe("changing triggers in bulk over the API", () => {
  it("lets an API key turn triggers off but not delete them", async () => {
    const { asked, api } = await operations();

    const disabled = await api.bulkTriggers?.(apiKey, { action: "disable", names: ["deploy"] });
    const deleted = await api.bulkTriggers?.(apiKey, { action: "delete", names: ["deploy"] });

    assert.equal(disabled?.status, "applied");
    assert.equal(deleted?.status, "forbidden");
    assert.deepEqual(asked, ["disable"]);
  });

  it("lets a CLI login delete them", async () => {
    const { asked, api } = await operations();

    const result = await api.bulkTriggers?.(cli, { action: "delete", names: ["deploy"] });

    assert.equal(result?.status, "applied");
    assert.deepEqual(asked, ["delete"]);
  });
});
