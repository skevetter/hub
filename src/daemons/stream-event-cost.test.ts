import assert from "node:assert/strict";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { describe, it, vi } from "vitest";
import { createTestDatabase, testDatabaseRuntime } from "../db/test-utils/embedded.js";
import { turnEndFixture } from "./test-utils/turn-end-fixture.js";

const EVENTS = 1_000;
/** The simulated gap between two events of a busy agent. */
const EVENT_GAP_MS = 100;

/** Counts every statement the database is sent from here on. */
function countStatements(client: PGlite): () => number {
  let count = 0;
  const query = client.query.bind(client);
  vi.spyOn(client, "query").mockImplementation((...input) => {
    count += 1;
    return query(...input);
  });
  const transaction = client.transaction.bind(client);
  vi.spyOn(client, "transaction").mockImplementation((operation) =>
    transaction((inner: Transaction) => {
      const statement = inner.query.bind(inner);
      vi.spyOn(inner, "query").mockImplementation((...input) => {
        count += 1;
        return statement(...input);
      });
      return operation(inner);
    }),
  );
  return () => count;
}

describe("the database cost of agent stream events", () => {
  it("stays under one statement in five events for a steady stream", async () => {
    const organizationId = "org-stream-cost";
    const database = await createTestDatabase({ organizationIds: [organizationId] });
    const fixture = await turnEndFixture({ database, organizationId });
    const { execution } = await fixture.dispatch();
    const client: unknown = Reflect.get(testDatabaseRuntime(database), "client");
    assert.ok(client instanceof PGlite);
    const statements = countStatements(client);
    const started = performance.now();

    for (let index = 0; index < EVENTS; index += 1) {
      await fixture.lifecycle.handleAgentStreamEvent(
        execution.id,
        { type: "timeline", provider: "claude", item: { type: "reasoning", text: "thinking" } },
        new Date(fixture.clock.now() + index * EVENT_GAP_MS),
      );
    }

    const perEvent = statements() / EVENTS;
    process.stdout.write(
      `stream events: ${perEvent.toFixed(3)} statements per event, ` +
        `${Math.round(performance.now() - started)} ms for ${EVENTS}\n`,
    );
    assert.ok(perEvent < 0.2);
    await fixture.lifecycle.stop();
    vi.restoreAllMocks();
  });
});
