import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import type { OperationAuthenticator } from "../auth/operation-auth.js";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import type { Database } from "../db/types.js";
import { createDatabasePublicOperationRepository } from "../public-operations/database-adapter.js";
import { createPublicOperations } from "../public-operations/index.js";
import { createRunReads } from "../public-operations/runs.js";
import { ProblemSchema, RunDetailSchema, RunListSchema } from "./contracts.js";
import { createPublicApi } from "./index.js";

const OWN = "runs-organization";
const OTHER = "other-organization";

async function seedRun(database: Database, organizationId: string, triggerName: string) {
  const project = await database.createProject({
    organizationId,
    name: triggerName,
    slug: `${triggerName}-${randomUUID().slice(0, 8)}`,
    createdByUserId: null,
  });
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "test" },
    normalizedConfiguration: { environments: [], triggers: [] },
    contentHash: randomUUID(),
  });
  await database.activateProjectConfigurationRevision(project.id, revision.id, []);
  const receipt = await database.persistManualEvent({
    organizationId,
    projectId: project.id,
    deliveryId: randomUUID(),
    source: "manual.run",
    payload: {},
    receivedAt: new Date(),
  });
  assert.equal(receipt.status, "accepted");
  if (receipt.status !== "accepted") throw new Error("receipt was not accepted");
  const { run } = await database.createAcceptedTriggerRun({
    organizationId,
    projectId: project.id,
    configurationRevisionId: revision.id,
    providerEventReceiptId: receipt.event.providerEventReceiptId,
    configuredTriggerName: triggerName,
    prompt: `prompt for ${triggerName}`,
    inputs: {},
    triggerContext: {},
    outputContext: {},
    deadlineAt: new Date(Date.now() + 3_600_000),
    stepIds: ["work"],
  });
  return run;
}

async function harness(allowedTriggers: readonly string[] | null = null) {
  const database = await createTestDatabase({ organizationIds: [OWN, OTHER] });
  const unused = () => Promise.reject(new Error("not used by run reads"));
  const operations = createPublicOperations(createDatabasePublicOperationRepository(database), {
    runReads: createRunReads(database),
    configurationForProject: () => {
      throw new Error("not used by run reads");
    },
    validateBundleForOrganization: unused,
    dispatchManualEvent: unused,
  });
  const authenticator: OperationAuthenticator = {
    reauthorize: () => Promise.resolve(true),
    authorize: (_request, scope) =>
      Promise.resolve({
        status: "authorized",
        access: {
          kind: "apiKey",
          credentialId: "key",
          organizationId: OWN,
          scopes: [scope],
          allowedTriggers,
        },
      }),
  };
  const api = createPublicApi({ status: "enabled", authenticator }, operations);
  const get = (path: string) => api.handle(new Request(`https://hub.test/api/v1${path}`));
  const list = async (query = "") => {
    const response = await get(`/runs${query}`);
    assert.equal(response.status, 200);
    return RunListSchema.parse(await response.json());
  };
  return { database, get, list };
}

describe("public run reads", () => {
  it("pages the organization's runs newest first and never another organization's", async () => {
    const { database, list } = await harness();
    const first = await seedRun(database, OWN, "deploy");
    const second = await seedRun(database, OWN, "review");
    const third = await seedRun(database, OWN, "deploy");
    await seedRun(database, OTHER, "deploy");

    const page = await list("?limit=2");
    assert.deepEqual(
      page.runs.map(({ id }) => id),
      [third.id, second.id],
    );
    assert.ok(page.nextCursor);
    const rest = await list(`?limit=2&cursor=${page.nextCursor}`);
    assert.deepEqual(
      rest.runs.map(({ id }) => id),
      [first.id],
    );
    assert.equal(rest.nextCursor, null);
  });

  it("filters by trigger, status and creation time", async () => {
    const { database, list } = await harness();
    const deploy = await seedRun(database, OWN, "deploy");
    const review = await seedRun(database, OWN, "review");
    await testDatabaseRuntime(database).query(
      "update trigger_runs set status = 'failed', created_at = '2020-01-01' where id = $1",
      [deploy.id],
    );
    const ids = async (query: string) => (await list(query)).runs.map(({ id }) => id);

    assert.deepEqual(await ids("?trigger=deploy"), [deploy.id]);
    assert.deepEqual(await ids("?status=running"), [review.id]);
    assert.deepEqual(await ids("?since=2021-01-01T00:00:00Z"), [review.id]);
    assert.deepEqual(await ids("?until=2021-01-01T00:00:00Z"), [deploy.id]);
  });

  it("rejects parameters it cannot honor", async () => {
    const { get } = await harness();
    for (const query of [
      "?limit=101",
      "?status=done",
      "?since=yesterday",
      "?cursor=nonsense",
      "?trigger=a&trigger=b",
      "?offset=1",
    ]) {
      const response = await get(`/runs${query}`);
      assert.equal(response.status, 400, query);
      assert.equal(ProblemSchema.parse(await response.json()).code, "invalid_request", query);
    }
  });

  it("returns a run with its prompt, steps and outputs", async () => {
    const { database, get } = await harness();
    const run = await seedRun(database, OWN, "deploy");
    await testDatabaseRuntime(database).query(
      `update workflow_step_runs set status = 'succeeded', output = '{"url":"https://done.test"}'
       where trigger_run_id = $1`,
      [run.id],
    );

    const response = await get(`/runs/${run.id}`);
    assert.equal(response.status, 200);
    const detail = RunDetailSchema.parse(await response.json());
    assert.equal(detail.prompt, "prompt for deploy");
    assert.deepEqual(
      detail.steps.map(({ id, status, output }) => ({ id, status, output })),
      [{ id: "work", status: "succeeded", output: { url: "https://done.test" } }],
    );
  });

  it("hides another organization's run", async () => {
    const { database, get } = await harness();
    const foreign = await seedRun(database, OTHER, "deploy");

    for (const id of [foreign.id, randomUUID()]) {
      const response = await get(`/runs/${id}`);
      assert.equal(response.status, 404);
      assert.equal(ProblemSchema.parse(await response.json()).code, "run_not_found");
    }
    assert.equal((await get("/runs/not-a-uuid")).status, 400);
  });

  it("limits a key with allowed triggers to their runs", async () => {
    const { database, get, list } = await harness(["deploy"]);
    const deploy = await seedRun(database, OWN, "deploy");
    const review = await seedRun(database, OWN, "review");

    assert.deepEqual(
      (await list()).runs.map(({ id }) => id),
      [deploy.id],
    );
    assert.deepEqual((await list("?trigger=review")).runs, []);
    assert.equal((await get(`/runs/${deploy.id}`)).status, 200);
    assert.equal((await get(`/runs/${review.id}`)).status, 404);
  });
});
