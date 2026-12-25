import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, it } from "vitest";
import type { OperationAuthenticator } from "../auth/operation-auth.js";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { createDatabasePublicOperationRepository } from "../public-operations/database-adapter.js";
import { createPublicOperations } from "../public-operations/index.js";
import type { PublicOperations } from "../public-operations/types.js";
import { createPublicApi } from "./index.js";

const URL_UNDER_TEST = "https://hub.test/api/v1/mcp";
const RUN_ID = "84af3583-23ff-4fcc-9838-ed3262499be2";

const authenticator: OperationAuthenticator = {
  authorize(request, scope) {
    if (request.headers.get("authorization") !== "Bearer good") {
      return Promise.resolve({ status: "unauthorized" });
    }
    if (scope === "runs:stop") return Promise.resolve({ status: "forbidden" });
    return Promise.resolve({
      status: "authorized",
      access: {
        kind: "apiKey",
        credentialId: "key-1",
        organizationId: "org-1",
        scopes: ["configuration:install", "runs:read"],
      },
    });
  },
  reauthorize: () => Promise.resolve(true),
};

async function hubApi() {
  const calls: unknown[] = [];
  const unused = () => Promise.reject(new Error("unused"));
  const real = createPublicOperations(
    createDatabasePublicOperationRepository(await createTestDatabase()),
    {
      configurationForProject: () => {
        throw new Error("unused");
      },
      validateBundleForOrganization: unused,
      dispatchManualEvent: unused,
    },
  );
  const operations: PublicOperations = {
    ...real,
    bulkTriggers: (_, input) => {
      calls.push(input);
      return Promise.resolve({ status: "applied", action: input.action, results: [] });
    },
    listTriggers: (_, query) => {
      calls.push(query);
      return Promise.resolve({ status: "listed", triggers: [] });
    },
    getRun: (_, runId) => {
      calls.push(runId);
      return Promise.resolve({ status: "run_not_found" });
    },
  };
  const api = createPublicApi({ status: "enabled", authenticator }, operations);
  return { api, calls };
}

async function connect(token: string) {
  const { api, calls } = await hubApi();
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(URL_UNDER_TEST), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: (input, init) => api.handle(new Request(input, init)),
    }),
  );
  return { client, calls };
}

describe("the Hub's MCP tools", () => {
  it("offers the API's operations with their arguments", async () => {
    const { client } = await connect("good");

    const { tools } = await client.listTools();

    const change = tools.find(({ name }) => name === "change_triggers");
    assert.deepEqual(change?.inputSchema.required, ["action", "names"]);
    assert.ok(tools.some(({ name }) => name === "list_runs"));
  });

  it("runs a tool as the operation it names", async () => {
    const { client, calls } = await connect("good");

    const result = await client.callTool({
      name: "change_triggers",
      arguments: { action: "disable", names: ["deploy"] },
    });

    assert.equal(result.isError, false);
    assert.deepEqual(calls, [{ action: "disable", names: ["deploy"] }]);
    assert.match(JSON.stringify(result.content), /disable/u);
  });

  it("passes on the answer the API gives when it refuses", async () => {
    const { client, calls } = await connect("good");

    const result = await client.callTool({ name: "get_run", arguments: { id: RUN_ID } });

    assert.equal(result.isError, true);
    assert.deepEqual(calls, [RUN_ID]);
    assert.match(JSON.stringify(result.content), /run_not_found/u);
  });

  it("lists triggers without their YAML unless the agent asks for it", async () => {
    const { client, calls } = await connect("good");

    await client.callTool({ name: "list_triggers", arguments: {} });
    await client.callTool({ name: "list_triggers", arguments: { view: "full", name: "deploy" } });

    assert.deepEqual(calls, [{ view: "summary" }, { view: "full", name: "deploy" }]);
  });

  it("refuses to connect without a credential the Hub knows", async () => {
    await assert.rejects(connect("wrong"));
  });

  it("answers only POST", async () => {
    const { api } = await hubApi();

    const response = await api.handle(new Request(URL_UNDER_TEST));

    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
  });
});
