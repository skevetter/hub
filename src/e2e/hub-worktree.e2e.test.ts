import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { beforeAll, describe, it } from "vitest";
import { HubE2E } from "./harness/index.js";
import { prebuildPaseoArtifacts, resolvePaseoWorktree } from "./harness/source-paseo.js";

const describeHubE2E = process.env["RUN_HUB_E2E"] === "1" ? describe : describe.skip;

describeHubE2E("a worktree per run", () => {
  beforeAll(async () => {
    await prebuildPaseoArtifacts(resolvePaseoWorktree());
  }, 600_000);

  it("gives two runs at once their own worktrees and removes both", async () => {
    const hub = await HubE2E.start();
    try {
      await hub.connect();
      await hub.daemonIsConnected();
      await hub.installRunWorktreeConfiguration();
      const before = hub.repositoryState();

      const runs = await Promise.all([hub.runInOwnWorktree("one"), hub.runInOwnWorktree("two")]);

      assert.notEqual(runs[0].path, runs[1].path);
      for (const run of runs) {
        assert.equal(run.status, "succeeded", run.output ?? "");
        // The later script read what the earlier one wrote, in the same directory.
        assert.match(run.output ?? "", /from-the-script/u);
        assert.ok(run.output?.includes(run.path));
        assert.equal(existsSync(run.path), false);
      }
      assert.deepEqual(hub.repositoryState(), before);

      const stopped = await hub.stopInOwnWorktree("three");
      assert.equal(stopped.status, "canceled");
      assert.equal(existsSync(stopped.path), false);
      assert.deepEqual(hub.repositoryState(), before);
    } finally {
      await hub.stop();
    }
  }, 420_000);
});
