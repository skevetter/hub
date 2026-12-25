import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { createHubApplication } from "./app.js";
import { createTestDatabase } from "./db/test-utils/embedded.js";
import { unlimitedEntitlementsFor } from "./entitlements/test-utils.js";

describe("Hub application", () => {
  it("serves execution completion capabilities without reply executors", async () => {
    const database = await createTestDatabase();
    const application = createHubApplication({
      database,
      entitlements: unlimitedEntitlementsFor(database),
      publicApi: { status: "unavailable" },
    });

    const response = await application.operations.handleExecutionCapabilities(
      new Request("https://hub.test/mcp", { method: "POST" }),
      randomUUID(),
    );

    assert.equal(response.status, 401);
  });
});
