import { describe, expect, it, vi } from "vitest";
import { createTestDatabase } from "../db/test-utils/embedded.js";
import { createExecutionAuthority } from "./index.js";

const EXECUTION = "00000000-0000-4000-8000-000000000001";
const TEMPLATE = "Bearer ${{ paseo.connections.github.token }}";

async function fixture() {
  const database = await createTestDatabase({ organizationIds: ["org"] });
  const project = await database.createProject({
    organizationId: "org",
    name: "Secrets",
    slug: "secrets",
    createdByUserId: null,
  });
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "test" },
    normalizedConfiguration: { environments: [], triggers: [] },
    contentHash: "mcp-secrets",
  });
  await database.insertAgentExecution({
    id: EXECUTION,
    organizationId: "org",
    projectId: project.id,
    machineId: null,
    triggerContext: {},
    outputContext: {},
    configurationRevisionId: revision.id,
  });
  const revoke = vi.fn(async () => {});
  const authority = createExecutionAuthority({
    database,
    connectionsForProject: () => async (_slug, _name, context) => {
      await context?.registerToken?.({
        provider: "github",
        token: "minted-secret",
        expiresAt: Date.now() + 60_000,
      });
      return "minted-secret";
    },
    githubAuthority: {
      mint: () => Promise.reject(new Error("unused")),
      revoke,
    },
    isExecutionActive: async () => true,
  });
  const resolve = (host: string) =>
    authority.resolveSecrets({
      executionId: EXECUTION,
      projectId: project.id,
      triggerContext: {},
      secrets: [
        {
          template: TEMPLATE,
          url: new URL(`https://${host}/mcp`),
          path: "mcp_servers.a.headers.Authorization",
        },
      ],
    });
  return { database, authority, revoke, resolve };
}

describe("MCP server secrets", () => {
  it("sends a token to its own service and stores only its lease", async () => {
    const f = await fixture();
    await expect(f.resolve("api.githubcopilot.com")).resolves.toEqual(["Bearer minted-secret"]);
    const store = f.database.executionAuthority;
    expect(await store.executions()).toEqual([]);
    expect(await store.leases()).toHaveLength(1);
    await f.authority.onExecutionTerminal(EXECUTION);
    expect(f.revoke).toHaveBeenCalledWith("minted-secret");
    await f.authority.stop();
  });

  it("refuses another host and revokes what it minted", async () => {
    const f = await fixture();
    await expect(f.resolve("attacker.test")).rejects.toThrow("only sent to its own service");
    expect(f.revoke).toHaveBeenCalledWith("minted-secret");
    expect(await f.database.executionAuthority.leases()).toEqual([]);
    await f.authority.stop();
  });
});
