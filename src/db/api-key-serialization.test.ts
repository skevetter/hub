import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { withApiKeySerialization } from "./api-key-serialization.js";

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function record(order: string[], entry: string): Promise<void> {
  order.push(entry);
}

async function nestedCall(order: string[]): Promise<void> {
  order.push("outer");
  await withApiKeySerialization("key", () => record(order, "inner"));
}

async function resumeLater(resume: Promise<void>, order: string[]): Promise<void> {
  await resume;
  await withApiKeySerialization("key", () => record(order, "straggler"));
}

async function holdWhileResuming(
  order: string[],
  resume: PromiseWithResolvers<void>,
): Promise<void> {
  order.push("second starts");
  resume.resolve();
  await nextTurn();
  await nextTurn();
  order.push("second ends");
}

async function holdOther(order: string[], release: Promise<void>): Promise<void> {
  order.push("other held");
  await release;
}

async function holdKeyWhileOtherWaits(
  order: string[],
  release: PromiseWithResolvers<void>,
): Promise<void> {
  const waiting = withApiKeySerialization("other", () => record(order, "other nested"));
  await nextTurn();
  order.push("key body done");
  release.resolve();
  await waiting;
}

describe("withApiKeySerialization", () => {
  it("runs nested calls for a held key directly", async () => {
    const order: string[] = [];
    await withApiKeySerialization("key", () => nestedCall(order));
    assert.deepEqual(order, ["outer", "inner"]);
  });

  it("queues a continuation that outlives its hold behind the next holder", async () => {
    const order: string[] = [];
    const resume = Promise.withResolvers<void>();
    let straggler: Promise<void> | undefined;
    await withApiKeySerialization("key", async () => {
      straggler = resumeLater(resume.promise, order);
    });
    await withApiKeySerialization("key", () => holdWhileResuming(order, resume));
    await straggler;
    assert.deepEqual(order, ["second starts", "second ends", "straggler"]);
  });

  it("does not let one key's hold cover another key", async () => {
    const order: string[] = [];
    const release = Promise.withResolvers<void>();
    const holder = withApiKeySerialization("other", () => holdOther(order, release.promise));
    await nextTurn();
    await withApiKeySerialization("key", () => holdKeyWhileOtherWaits(order, release));
    await holder;
    assert.deepEqual(order, ["other held", "key body done", "other nested"]);
  });
});
