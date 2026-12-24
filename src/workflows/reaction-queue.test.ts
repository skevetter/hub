import { strict as assert } from "node:assert";
import { describe, it } from "vitest";
import { ReactionQueue } from "./reaction-queue.js";

describe("reaction queue", () => {
  it("runs one run's updates in order, after a failure too, without blocking other runs", async () => {
    const queue = new ReactionQueue();
    const gate = Promise.withResolvers<void>();
    const order: string[] = [];

    const accepted = queue.run("run-1", async () => {
      await gate.promise;
      order.push("accepted");
      throw new Error("provider down");
    });
    const started = queue.run("run-1", async () => {
      order.push("started");
    });
    await queue.run("run-2", async () => {
      order.push("other run");
    });
    gate.resolve();

    await assert.rejects(accepted, /provider down/);
    await started;
    await queue.settled("run-1");
    assert.deepEqual(order, ["other run", "accepted", "started"]);
  });
});
