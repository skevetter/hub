import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { chooseDaemon } from "./daemon-choice.js";

const ONE = { daemon: "one", daemonId: "1" };
const SEVERAL = {
  ...ONE,
  daemons: [
    { name: "one", daemonId: "1" },
    { name: "two", daemonId: "2" },
    { name: "three", daemonId: "3" },
  ],
};

describe("chooseDaemon", () => {
  it("keeps a single target, whatever else is known", () => {
    const chosen = chooseDaemon(ONE, {
      dispatchable: [],
      sessionDaemonId: "9",
      previousDaemonId: "8",
    });
    assert.deepEqual(chosen, { daemonId: "1", name: "one" });
  });

  it.each([
    ["the first when it is available", ["1", "2"], "1"],
    ["the next available in list order", ["3", "2"], "2"],
    ["the first listed when none is available", [], "1"],
  ])("takes %s", (_name, dispatchable, expected) => {
    assert.equal(chooseDaemon(SEVERAL, { dispatchable }).daemonId, expected);
  });

  it("takes the first when availability is not tracked", () => {
    assert.equal(chooseDaemon(SEVERAL, { dispatchable: undefined }).daemonId, "1");
  });

  it("stays where the run already is while that daemon is available", () => {
    const facts = { previousDaemonId: "3" };
    assert.equal(chooseDaemon(SEVERAL, { ...facts, dispatchable: ["1", "3"] }).daemonId, "3");
    assert.equal(chooseDaemon(SEVERAL, { ...facts, dispatchable: ["2"] }).daemonId, "2");
  });

  it("follows the conversation to an offline daemon, before anything else", () => {
    const chosen = chooseDaemon(SEVERAL, {
      dispatchable: ["1"],
      sessionDaemonId: "2",
      previousDaemonId: "1",
    });
    assert.deepEqual(chosen, { daemonId: "2", name: "two" });
  });

  it("follows the conversation to a daemon no longer listed", () => {
    const chosen = chooseDaemon(SEVERAL, { dispatchable: ["1"], sessionDaemonId: "9" });
    assert.deepEqual(chosen, { daemonId: "9", name: undefined });
  });

  it("passes over a full daemon", () => {
    assert.equal(chooseDaemon(SEVERAL, { dispatchable: ["1", "2"], full: ["1"] }).daemonId, "2");
  });

  it("stays on the run's full daemon, and waits on an online one when all are full", () => {
    const facts = { dispatchable: ["2", "3"], full: ["2", "3"] };
    assert.equal(chooseDaemon(SEVERAL, { ...facts, previousDaemonId: "3" }).daemonId, "3");
    assert.equal(chooseDaemon(SEVERAL, facts).daemonId, "2");
  });
});
