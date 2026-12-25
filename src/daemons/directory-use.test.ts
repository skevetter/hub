import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { ARCHIVE_WAIT_MS, DirectoryUse, type ArchiveCandidate } from "./directory-use.js";

const START = 1_000_000;

function archive(cwd = "/work/repo", daemonId = "one"): ArchiveCandidate {
  return {
    id: "execution",
    daemonId,
    hubAction: "archive",
    completedAt: new Date(START),
    launchIntent: { environment: { cwd } },
  };
}

function directories() {
  const clock = { now: START };
  const use = new DirectoryUse(() => clock.now);
  const freed: string[] = [];
  use.onArchiveFreed((daemonId) => freed.push(daemonId));
  return { clock, use, freed };
}

describe("directory use by scripts and archives", () => {
  it("lets an archive go only when no script is in its directory or below it", () => {
    const { use, freed } = directories();
    const first = use.takeForScript("one", "/work/repo/");
    const second = use.takeForScript("one", "/work/repo/packages/app");

    assert.equal(use.mayArchive(archive()), false);
    first();
    assert.deepEqual(freed, []);
    second();
    assert.deepEqual(freed, ["one"]);
    assert.deepEqual(use.waitingArchives("one"), ["execution"]);
    assert.equal(use.mayArchive(archive()), true);
  });

  it("ignores scripts on another daemon or in another directory", () => {
    const { use } = directories();
    use.takeForScript("two", "/work/repo");
    use.takeForScript("one", "/work/repo-other");
    use.takeForScript("one", "/work");

    assert.equal(use.mayArchive(archive()), true);
  });

  it("holds new scripts while an archive waits for an earlier one, however long it takes", () => {
    const { clock, use } = directories();
    const release = use.takeForScript("one", "/work/repo");
    use.mayArchive(archive());
    clock.now += 10 * ARCHIVE_WAIT_MS;

    assert.equal(use.archiveBlocksScript([archive()], "one", "/work/repo"), true);
    release();
    assert.equal(use.archiveBlocksScript([archive()], "one", "/work/repo"), true);
    use.archived("execution");
    assert.equal(use.archiveBlocksScript([], "one", "/work/repo"), false);
  });

  it("stops holding scripts for an archive the daemon never confirms", () => {
    const { clock, use } = directories();
    assert.equal(use.archiveBlocksScript([archive()], "one", "/work/repo"), true);
    use.mayArchive(archive());
    clock.now += ARCHIVE_WAIT_MS + 1;

    assert.equal(use.archiveBlocksScript([archive()], "one", "/work/repo"), false);
  });
});
