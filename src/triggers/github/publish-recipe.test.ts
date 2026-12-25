import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { compileTriggerDocument } from "../configuration/index.js";

/** The documented steps that publish a CI fix, run as written against throwaway repositories. */
const RECIPE = z
  .string()
  .parse(
    readFileSync("docs/github-ci-triggers.md", "utf8")
      .split("## Open a draft pull request with the fix")[1]
      ?.split("```yaml\n")[1]
      ?.split("```")[0],
  );

const { steps } = z
  .object({ steps: z.array(z.looseObject({ id: z.string(), script: z.string().optional() })) })
  .parse(parse(RECIPE));
const PUSH_SCRIPT = z.string().parse(steps.find((step) => step.id === "push")?.script);

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  return execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8" }).trim();
}

function commit(cwd: string, file: string): string {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), file);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", file);
  return git(cwd, "rev-parse", "HEAD");
}

function scene(run: { branch?: string; fork?: boolean } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "publish-recipe-"));
  directories.push(root);
  const remote = path.join(root, "remote.git");
  const checkout = path.join(root, "checkout");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "init", "-q", "-b", "main", checkout);
  const failed = commit(checkout, "app.txt");
  git(checkout, "push", "-q", remote, "main");
  const event = {
    github: {
      workflow_run: { id: 10, branch: "main", head_sha: failed, fork: false, ...run },
    },
  };
  const push = () =>
    spawnSync(
      "/bin/sh",
      ["-c", PUSH_SCRIPT.replace("https://github.com/acme/webapp.git", remote)],
      {
        cwd: checkout,
        encoding: "utf8",
        env: { ...process.env, HUB_EVENT_JSON: JSON.stringify(event) },
      },
    );
  const branches = () => git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads");
  const head = () => git(remote, "rev-parse", "main");
  return { checkout, failed, push, branches, head };
}

describe("the documented push step", () => {
  it("compiles with the trigger around it", () => {
    compileTriggerDocument(RECIPE);
  });

  it("pushes the fix to a new branch, prints its name and runs no checkout hook", () => {
    const { checkout, failed, push, branches, head } = scene();
    git(checkout, "checkout", "-q", "-b", "agent-branch");
    commit(checkout, "fix.txt");
    const marker = path.join(checkout, "hook-ran");
    writeFileSync(path.join(checkout, ".git/hooks/pre-push"), `#!/bin/sh\ntouch ${marker}\n`, {
      mode: 0o755,
    });

    const result = push();

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout, "hub/ci-fix-10");
    assert.equal(branches(), "hub/ci-fix-10\nmain");
    assert.equal(head(), failed);
    assert.equal(existsSync(marker), false);
  });

  it.each([
    ["a fork's run", { fork: true }, "fix.txt", /came from a fork/u],
    ["another failing branch", { branch: "feature" }, "fix.txt", /is not main/u],
    ["no new commit", {}, undefined, /no new commit/u],
    ["a workflow change", {}, ".github/workflows/x.yml", /change \.github/u],
  ])("refuses %s", (_name, run, file, reason) => {
    const { checkout, push, branches } = scene(run);
    if (file !== undefined) commit(checkout, file);

    const result = push();

    assert.equal(result.status, 1);
    assert.match(result.stdout, reason);
    assert.equal(branches(), "main");
  });

  it("refuses a commit that does not build on the failing one", () => {
    const { checkout, push, branches } = scene();
    git(checkout, "checkout", "-q", "--orphan", "elsewhere");
    commit(checkout, "other.txt");

    const result = push();

    assert.equal(result.status, 1);
    assert.match(result.stdout, /does not build on/u);
    assert.equal(branches(), "main");
  });
});
