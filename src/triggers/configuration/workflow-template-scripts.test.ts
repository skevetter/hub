import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { WORKFLOW_TEMPLATES } from "./workflow-template-list.js";
import { fillWorkflowTemplate, type TemplateCheckout } from "./workflow-templates.js";

/** The templates' script steps, run as written against throwaway repositories. */
function scriptOf(id: string, step = "push", checkout: TemplateCheckout = "dedicated"): string {
  const template = WORKFLOW_TEMPLATES.find((candidate) => candidate.id === id);
  assert.ok(template !== undefined);
  const filled = fillWorkflowTemplate(
    template,
    {
      DAEMON: "devbox",
      CWD: "/srv/webapp",
      REPOSITORY: "acme/webapp",
      BASE_BRANCH: checkout === "worktree" ? "trusted" : "main",
      CONNECTION: "github",
      INSTALL_COMMAND: 'test -z "${GH_TOKEN+x}" && cat deps.txt > installed.txt',
      FROM_USERS: "alice",
      ACTORS: "alice@example.com",
      TIMEZONE: "UTC",
    },
    { checkout },
  );
  assert.equal(filled.status, "ok");
  const { steps } = z
    .object({
      steps: z.array(z.looseObject({ id: z.string(), script: z.string().optional() })),
    })
    .parse(parse(filled.yaml));
  return z.string().parse(steps.find((candidate) => candidate.id === step)?.script);
}

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.com"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...IDENTITY, ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}

function commit(cwd: string, file: string): string {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), file);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", file);
  return git(cwd, "rev-parse", "HEAD");
}

const TOKEN = "ghs_test_token";

const FAKE_GH = String.raw`#!/usr/bin/env node
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
assert.equal(process.env.GH_TOKEN, "ghs_test_token");
const [command, hostFlag, host, methodFlag, method, endpoint, inputFlag, inputFile] =
  process.argv.slice(2);
assert.deepEqual(
  [command, hostFlag, host, methodFlag, method, inputFlag, inputFile],
  ["api", "--hostname", "github.com", "--method", "POST", "--input", "-"],
);
const git = (args, input) => execFileSync("git", [
  "-c", "user.name=GitHub App", "-c", "user.email=app@users.noreply.github.com", ...args,
], { cwd: process.env.FAKE_GH_REMOTE, input, encoding: "utf8" }).trim();
const body = JSON.parse(readFileSync(0, "utf8"));
const failure = process.env.FAKE_GH_FAILURE;
const refs = git(["for-each-ref", "--format=%(refname)", "refs/paseo-hub"]).split("\n");
assert.equal(refs.length, 1);
assert.match(refs[0], /^refs\/paseo-hub\/[0-9a-f-]+\/objects$/);

switch (endpoint) {
  case "repos/acme/webapp/git/commits": {
    assert.deepEqual(Object.keys(body).sort(), ["message", "parents", "tree"]);
    const { message, parents, tree } = body;
    assert.equal(parents.length, 1);
    if (failure === "commit") {
      console.error("gh: commit creation failed");
      process.exit(1);
    }
    const sha = git(
      ["commit-tree", "--no-gpg-sign", tree, "-p", parents[0], "-F", "-"],
      failure === "message" ? message.trimEnd() + " \n" : message,
    );
    process.stdout.write(JSON.stringify({
      sha,
      parents: parents.map((sha) => ({ sha })),
      tree: { sha: failure === "tree" ? git(["rev-parse", "main^{tree}"]) : tree },
      verification: { verified: failure !== "unverified" },
    }));
    break;
  }
  case "repos/acme/webapp/git/refs": {
    assert.deepEqual(Object.keys(body).sort(), ["ref", "sha"]);
    assert.equal(body.ref, refs[0].replace(/\/objects$/, "/signed"));
    git(["update-ref", body.ref, body.sha, "0".repeat(40)]);
    if (failure === "ref") {
      console.error("gh: lost response to ref creation");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ ref: body.ref, object: { sha: body.sha } }));
    break;
  }
  default:
    assert.fail("unexpected endpoint: " + endpoint);
}
`;

function ghEnv(remote: string) {
  return {
    PATH: `${path.dirname(remote)}:${process.env["PATH"] ?? ""}`,
    FAKE_GH_REMOTE: remote,
    GH_TOKEN: TOKEN,
  };
}

function stagedRefs(remote: string): string {
  return git(remote, "for-each-ref", "--format=%(refname)", "refs/paseo-hub");
}

function messageOf(cwd: string, sha: string): string {
  const raw = execFileSync("git", ["cat-file", "commit", sha], { cwd, encoding: "utf8" });
  return raw.slice(raw.indexOf("\n\n") + 2);
}

function scene(id: string) {
  const root = mkdtempSync(path.join(tmpdir(), "workflow-template-"));
  directories.push(root);
  const remote = path.join(root, "remote.git");
  const checkout = path.join(root, "checkout");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "init", "-q", "-b", "main", checkout);
  const start = commit(checkout, "app.txt");
  git(checkout, "push", "-q", remote, "main");
  writeFileSync(path.join(root, "gh"), FAKE_GH, { mode: 0o755 });
  const script = scriptOf(id).replace("https://github.com/acme/webapp.git", remote);
  const push = ({ failure, runId = 10 }: { failure?: string; runId?: number | string } = {}) => {
    const event = {
      manual: { delivery_id: "delivery-1" },
      github: {
        item: { number: 7 },
        workflow_run: { id: runId, branch: "main", head_sha: start, fork: false },
      },
    };
    return spawnSync("/bin/sh", ["-c", script], {
      cwd: checkout,
      encoding: "utf8",
      env: {
        ...process.env,
        ...ghEnv(remote),
        ...(failure === undefined ? {} : { FAKE_GH_FAILURE: failure }),
        HUB_EVENT_JSON: JSON.stringify(event),
      },
    });
  };
  const branches = () => git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads");
  return { checkout, remote, push, branches };
}

/** Any script step of a template, run in the checkout against the throwaway remote. */
function runScript(
  id: string,
  step: string,
  { checkout, remote }: Record<"checkout" | "remote", string>,
  mode?: TemplateCheckout,
) {
  const script = scriptOf(id, step, mode).replace("https://github.com/acme/webapp.git", remote);
  return spawnSync("/bin/sh", ["-c", script], {
    cwd: checkout,
    encoding: "utf8",
    env: {
      ...process.env,
      ...ghEnv(remote),
      HUB_EVENT_JSON: JSON.stringify({ manual: { delivery_id: "delivery-1" } }),
    },
  });
}

describe.each(["implement-issue", "plan-approve-apply", "weekly-dependency-update"])(
  "the %s title step",
  (id) => {
    it("reads the newest subject without a newline or checkout hooks", () => {
      const repo = scene(id);
      const subject = "fix(parser): preserve the latest value";
      git(repo.checkout, "commit", "-q", "--allow-empty", "-m", subject);
      const marker = path.join(repo.checkout, "hook-ran");
      writeFileSync(
        path.join(repo.checkout, ".git/hooks/post-checkout"),
        `#!/bin/sh\ntouch ${marker}\n`,
        {
          mode: 0o755,
        },
      );
      const result = runScript(id, "title", repo);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.stdout, subject);
      assert.equal(existsSync(marker), false);
    });

    it("limits a long subject to 120 characters", () => {
      const repo = scene(id);
      const subject = "fix: " + "é".repeat(130);
      git(repo.checkout, "commit", "-q", "--allow-empty", "-m", subject);
      const result = runScript(id, "title", repo);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.stdout, Array.from(subject).slice(0, 120).join(""));
    });
  },
);

const PUSHING = [
  ["fix-failing-ci", /^hub\/ci-fix-10$/u],
  ["implement-issue", /^hub\/issue-7$/u],
  ["weekly-dependency-update", /^hub\/deps-\d{8}-\d{4}$/u],
] as const;

describe.each(PUSHING)("the %s push step", (id, branch) => {
  it("publishes verified replacements in order and leaves the checkout on the signed tip", () => {
    const repo = scene(id);
    const { checkout, remote, push } = repo;
    const first = commit(checkout, "fix.txt");
    const message =
      'fix: keep "$(touch message-marker)" verbatim\n\nBody with \\ and "quotes".\n\n';
    execFileSync(
      "git",
      [...IDENTITY, "commit", "-q", "--allow-empty", "--cleanup=verbatim", "-F", "-"],
      {
        cwd: checkout,
        input: message,
      },
    );
    const marker = path.join(checkout, "hook-ran");
    for (const hook of ["pre-push", "post-checkout", "reference-transaction"]) {
      writeFileSync(path.join(checkout, ".git/hooks", hook), "#!/bin/sh\ntouch hook-ran\n", {
        mode: 0o755,
      });
    }
    writeFileSync(path.join(checkout, "fix.txt"), "uncommitted");
    const head = git(checkout, "rev-parse", "HEAD");

    const result = push();

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, branch);
    assert.equal(stagedRefs(remote), "");
    const signed = git(remote, "rev-parse", result.stdout);
    assert.notEqual(signed, head);
    assert.equal(git(remote, "log", "--format=%an", `main..${signed}`), "GitHub App\nGitHub App");
    assert.equal(git(remote, "rev-parse", `${signed}~2`), git(remote, "rev-parse", "main"));
    for (const [original, replacement] of [
      [first, `${signed}^`],
      [head, signed],
    ] as const) {
      assert.equal(
        git(remote, "rev-parse", `${replacement}^{tree}`),
        git(checkout, "rev-parse", `${original}^{tree}`),
      );
      assert.equal(messageOf(remote, replacement), messageOf(checkout, original));
    }
    assert.equal(git(checkout, "rev-parse", "HEAD"), signed);
    assert.equal(git(checkout, "rev-parse", "main"), head);
    assert.match(git(checkout, "diff", "--", "fix.txt"), /\+uncommitted/u);
    assert.equal(existsSync(marker), false);
    assert.equal(existsSync(path.join(checkout, "message-marker")), false);
    if (id !== "fix-failing-ci") {
      const title = runScript(id, "title", repo);
      assert.equal(title.status, 0, title.stdout + title.stderr);
      assert.equal(title.stdout, message.split("\n")[0]);
    }
  });

  it("pushes nothing when the agent committed nothing", () => {
    const { remote, push, branches } = scene(id);

    const result = push();

    // This push step only runs after the agent reports an update, so no commit is a failure.
    if (id === "weekly-dependency-update") {
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout, /no new commit/u);
    } else {
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.stdout, "nothing to push");
    }
    assert.equal(branches(), "main");
    assert.equal(stagedRefs(remote), "");
  });

  it("refuses a change to .github and unrelated history", () => {
    const workflow = scene(id);
    commit(workflow.checkout, ".github/workflows/x.yml");
    const changed = workflow.push();
    assert.equal(changed.status, 1);
    assert.match(changed.stdout, /change \.github/u);
    assert.equal(workflow.branches(), "main");
    assert.equal(stagedRefs(workflow.remote), "");

    const orphan = scene(id);
    git(orphan.checkout, "checkout", "-q", "--orphan", "elsewhere");
    commit(orphan.checkout, "other.txt");
    const unrelated = orphan.push();
    assert.equal(unrelated.status, 1);
    assert.match(unrelated.stdout, /refused/u);
    assert.equal(orphan.branches(), "main");
  });
});

it("treats a shell expression in a branch name as data", () => {
  const { checkout, remote, push } = scene("fix-failing-ci");
  commit(checkout, "fix.txt");
  const runId = "$(touch>branch-marker)";

  const result = push({ runId });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, `hub/ci-fix-${runId}`);
  assert.equal(
    git(remote, "rev-parse", `refs/heads/${result.stdout}`),
    git(checkout, "rev-parse", "HEAD"),
  );
  assert.equal(existsSync(path.join(checkout, "branch-marker")), false);
});

it("refuses a merge before publishing anything", () => {
  const { checkout, remote, push, branches } = scene("implement-issue");
  git(checkout, "checkout", "-qb", "side");
  commit(checkout, "side.txt");
  git(checkout, "checkout", "-q", "main");
  commit(checkout, "fix.txt");
  git(checkout, "merge", "-q", "--no-edit", "side");

  const result = push();

  assert.equal(result.status, 1);
  assert.match(result.stdout, /merge commits/u);
  assert.equal(branches(), "main");
  assert.equal(stagedRefs(remote), "");
});

it.each([
  ["commit", /commit creation failed/u],
  ["unverified", /did not verify commit/u],
  ["tree", /changed the tree/u],
  ["message", /changed a commit tree or message/u],
  ["ref", /lost response to ref creation/u],
] as const)("leaves no new branch or staging refs after a %s failure", (failure, reason) => {
  const { checkout, remote, push, branches } = scene("implement-issue");
  const head = commit(checkout, "fix.txt");

  const result = push({ failure });

  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, reason);
  assert.equal(branches(), "main");
  assert.equal(stagedRefs(remote), "");
  assert.equal(git(checkout, "rev-parse", "HEAD"), head);
});

it("does not force a non-fast-forward branch update", () => {
  const { checkout, remote, push } = scene("implement-issue");
  const prior = commit(checkout, "previous.txt");
  git(checkout, "push", "-q", remote, "HEAD:refs/heads/hub/issue-7");
  git(checkout, "checkout", "-q", "--detach", "HEAD^");
  commit(checkout, "fix.txt");

  const result = push();

  assert.equal(result.status, 1);
  assert.equal(git(remote, "rev-parse", "hub/issue-7"), prior);
  assert.equal(stagedRefs(remote), "");
});

describe("a pushed branch after the base has moved", () => {
  it("still goes out, holding only the agent's commit", () => {
    const { checkout, remote, push } = scene("implement-issue");
    git(checkout, "checkout", "-q", "--detach");
    commit(checkout, "fix.txt");
    const other = `${checkout}-other`;
    git(path.dirname(checkout), "clone", "-q", remote, other);
    commit(other, "moved.txt");
    git(other, "push", "-q", "origin", "main");

    const result = push();

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(git(remote, "log", "--format=%s", "main..hub/issue-7"), "fix.txt");
  });
});

describe.each(["push-wait-fix", "fix-until-green"])("%s CI fix", (id) => {
  it("adds verified fixes to the published tip and refuses to rewrite it", () => {
    const first = scene(id);
    git(first.checkout, "checkout", "-q", "--detach");
    commit(first.checkout, "work.txt");
    const pushed = first.push();
    assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);
    assert.match(pushed.stdout, /^hub\/task-[0-9a-f]{12}$/u);

    const fix = () => runScript(id, "push-fix", first);
    for (const file of ["fix.txt", "follow-up.txt"]) {
      const ciSha = git(first.remote, "rev-parse", pushed.stdout);
      git(first.checkout, "checkout", "-q", "--detach", ciSha);
      const unsigned = commit(first.checkout, file);

      const fixed = fix();

      assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
      assert.equal(fixed.stdout, pushed.stdout);
      const signed = git(first.remote, "rev-parse", fixed.stdout);
      assert.notEqual(signed, unsigned);
      assert.equal(git(first.remote, "rev-parse", `${signed}^`), ciSha);
      assert.equal(git(first.checkout, "rev-parse", "HEAD"), signed);
      assert.equal(stagedRefs(first.remote), "");
    }

    git(first.checkout, "reset", "-q", "--hard", "HEAD~3");
    commit(first.checkout, "rewrite.txt");
    assert.match(fix().stdout, /does not build on/u);
  });

  it("fails the run when CI failed and the fix step committed nothing", () => {
    const first = scene(id);
    git(first.checkout, "checkout", "-q", "--detach");
    commit(first.checkout, "work.txt");
    const pushed = first.push();
    assert.equal(pushed.status, 0, pushed.stdout + pushed.stderr);

    const result = runScript(id, "push-fix", first);

    assert.equal(result.status, 1);
    assert.match(result.stdout, /CI is still failing/u);
  });

  it("stops the run when the agent committed nothing", () => {
    const result = scene(id).push();

    assert.equal(result.status, 1);
    assert.match(result.stdout, /no new commit/u);
  });
});

it("pushes the worktree's commit without pushing the original checkout's commit", () => {
  const { checkout, remote } = scene("plan-approve-apply");
  git(checkout, "push", "-q", remote, "main:trusted");
  const worktree = `${checkout}-worktree`;
  git(checkout, "worktree", "add", "-q", "--detach", worktree, "main");
  commit(checkout, "local.txt");
  const head = commit(worktree, "work.txt");

  const result = runScript(
    "plan-approve-apply",
    "push",
    { checkout: worktree, remote },
    "worktree",
  );

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /^hub\/task-[0-9a-f]{12}$/u);
  const signed = git(remote, "rev-parse", result.stdout);
  assert.notEqual(signed, head);
  assert.equal(git(worktree, "rev-parse", "HEAD"), signed);
  assert.equal(
    git(remote, "rev-parse", `${signed}^{tree}`),
    git(worktree, "rev-parse", `${head}^{tree}`),
  );
  assert.equal(git(remote, "log", "--format=%s", `main..${result.stdout}`), "work.txt");
  assert.equal(git(checkout, "log", "-1", "--format=%s"), "local.txt");
});

describe.each([
  "fix-failing-ci",
  "implement-issue",
  "plan-approve-apply",
  "push-wait-fix",
  "fix-until-green",
  "weekly-dependency-update",
])("the %s install step", (id) => {
  it("installs in a fresh worktree from the authored base without cleaning either checkout", () => {
    const { checkout, remote } = scene(id);
    git(checkout, "checkout", "-q", "-b", "trusted");
    commit(checkout, "deps.txt");
    git(checkout, "push", "-q", remote, "trusted");
    git(checkout, "checkout", "-q", "main");
    const worktree = `${checkout}-worktree`;
    git(checkout, "worktree", "add", "-q", "-b", "hub/run", worktree, "trusted");
    writeFileSync(path.join(checkout, "app.txt"), "uncommitted");
    writeFileSync(path.join(checkout, ".git/info/exclude"), "setup.txt\n");
    writeFileSync(path.join(worktree, "setup.txt"), "created by setup");

    const result = runScript(id, "install", { checkout: worktree, remote }, "worktree");

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(existsSync(path.join(worktree, "installed.txt")), true);
    assert.equal(existsSync(path.join(worktree, "setup.txt")), true);
    assert.equal(existsSync(path.join(checkout, ".git/packed-refs")), true);
    assert.equal(existsSync(path.join(checkout, "installed.txt")), false);
    assert.match(git(checkout, "diff", "--", "app.txt"), /\+uncommitted/u);
    assert.equal(git(checkout, "branch", "--show-current"), "main");
  });

  it("replaces setup changes to tracked files only in a linked worktree", () => {
    const { checkout, remote } = scene(id);
    git(checkout, "checkout", "-q", "-b", "trusted");
    commit(checkout, "deps.txt");
    const worktree = `${checkout}-worktree`;
    git(checkout, "worktree", "add", "-q", "--detach", worktree, "trusted");
    writeFileSync(path.join(worktree, "app.txt"), "setup change");
    writeFileSync(path.join(checkout, "app.txt"), "new trusted version");
    git(checkout, "add", "app.txt");
    git(checkout, "commit", "-q", "-m", "update app");
    git(checkout, "push", "-q", remote, "trusted");
    writeFileSync(path.join(checkout, "app.txt"), "main clone change");

    const result = runScript(id, "install", { checkout: worktree, remote }, "worktree");

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(git(worktree, "show", "HEAD:app.txt"), "new trusted version");
    assert.equal(git(worktree, "status", "--porcelain", "--", "app.txt"), "");
    assert.match(git(checkout, "diff", "--", "app.txt"), /\+main clone change/u);
    assert.equal(git(checkout, "branch", "--show-current"), "trusted");
  });

  it("does not overwrite a main clone's tracked changes with the worktree script", () => {
    const { checkout, remote } = scene(id);
    git(checkout, "checkout", "-q", "-b", "trusted");
    commit(checkout, "deps.txt");
    git(checkout, "push", "-q", remote, "trusted");
    const other = `${checkout}-other`;
    git(path.dirname(checkout), "clone", "-q", remote, other);
    git(other, "checkout", "-q", "trusted");
    writeFileSync(path.join(other, "app.txt"), "remote change");
    git(other, "add", "app.txt");
    git(other, "commit", "-q", "-m", "update app");
    git(other, "push", "-q", "origin", "trusted");
    writeFileSync(path.join(checkout, "app.txt"), "local change");

    const result = runScript(id, "install", { checkout, remote }, "worktree");

    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(git(checkout, "diff", "--", "app.txt"), /\+local change/u);
    assert.equal(git(checkout, "branch", "--show-current"), "trusted");
  });

  it("refuses a worktree of a reftable clone", () => {
    const { checkout, remote } = scene(id);
    // Read by `git config`, without the clone needing a Git new enough to make one.
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "extensions.refstorage");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "reftable");

    const result = runScript(id, "install", { checkout, remote }, "worktree");
    vi.unstubAllEnvs();

    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /^refused: a reftable clone/u);
  });

  it("installs from the base branch, removing what an earlier run left, without hooks", () => {
    const { checkout, remote } = scene(id);
    const other = `${checkout}-other`;
    git(path.dirname(checkout), "clone", "-q", remote, other);
    commit(other, "deps.txt");
    git(other, "push", "-q", "origin", "main");
    git(checkout, "checkout", "-q", "--detach");
    commit(checkout, "agent.txt");
    writeFileSync(path.join(checkout, ".git/info/exclude"), "ignored.txt\n");
    writeFileSync(path.join(checkout, "ignored.txt"), "left behind");
    const marker = path.join(checkout, "hook-ran");
    writeFileSync(path.join(checkout, ".git/hooks/post-checkout"), `#!/bin/sh\ntouch ${marker}\n`, {
      mode: 0o755,
    });

    writeFileSync(path.join(checkout, ".git/paseo-hub-checkout"), "");

    const result = runScript(id, "install", { checkout, remote });

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(existsSync(path.join(checkout, "installed.txt")), true);
    assert.equal(existsSync(path.join(checkout, "agent.txt")), false);
    assert.equal(existsSync(path.join(checkout, "ignored.txt")), false);
    assert.equal(existsSync(marker), false);
  });

  it("touches nothing in a checkout nobody marked as the trigger's own", () => {
    const { checkout, remote } = scene(id);
    writeFileSync(path.join(checkout, ".env"), "SECRET=1");
    writeFileSync(path.join(checkout, "app.txt"), "uncommitted");

    const result = runScript(id, "install", { checkout, remote });

    assert.equal(result.status, 1);
    assert.match(result.stdout, /not marked[\s\S]*paseo-hub-checkout/u);
    assert.equal(existsSync(path.join(checkout, ".env")), true);
    assert.match(git(checkout, "diff", "--", "app.txt"), /\+uncommitted/u);
    assert.equal(git(checkout, "branch", "--show-current"), "main");
  });
});

describe("a shallow checkout", () => {
  it.each(["install", "push"])("stops the %s step with the real reason", (step) => {
    const { checkout, remote } = scene("implement-issue");
    commit(checkout, "second.txt");
    git(checkout, "push", "-q", remote, "main");
    const shallow = `${checkout}-shallow`;
    git(path.dirname(checkout), "clone", "-q", "--depth=1", `file://${remote}`, shallow);
    writeFileSync(path.join(shallow, ".git/paseo-hub-checkout"), "");

    const result = runScript("implement-issue", step, { checkout: shallow, remote });

    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /shallow clone[\s\S]*git fetch --unshallow/u);
  });
});

/** A Git server which refuses every request that does not carry the token. */
async function privateRemote(root: string, token: string) {
  const expected = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const server = createServer((request, response) => {
    if (request.headers.authorization !== expected) {
      response.writeHead(401, { "www-authenticate": 'Basic realm="git"' }).end();
      return;
    }
    const url = new URL(request.url ?? "/", "http://localhost");
    const backend = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        REMOTE_USER: "x-access-token",
        REQUEST_METHOD: request.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
      },
    });
    request.pipe(backend.stdin);
    const chunks: Buffer[] = [];
    backend.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    backend.on("close", () => {
      const output = Buffer.concat(chunks);
      const end = output.indexOf("\r\n\r\n");
      const headers = output.subarray(0, end).toString().split("\r\n");
      for (const header of headers) {
        const [name = "", value = ""] = header.split(": ");
        if (name !== "Status") response.setHeader(name, value);
        else response.statusCode = Number.parseInt(value, 10);
      }
      response.end(output.subarray(end + 4));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Runs a script without blocking the server, and with no Git credential but the token's. */
function runWithToken(
  script: string,
  { checkout, remote }: { checkout: string; remote: string },
  token: string,
) {
  return new Promise<{ status: number | null; stdout: string }>((resolve) => {
    const child = spawn("/bin/sh", ["-c", script], {
      cwd: checkout,
      env: {
        ...ghEnv(remote),
        HOME: checkout,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GH_TOKEN: token,
        HUB_EVENT_JSON: JSON.stringify({ manual: { delivery_id: "delivery-1" } }),
      },
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.on("close", (status) => resolve({ status, stdout }));
  });
}

describe("a private repository", () => {
  it.each([
    { sent: TOKEN, status: 0 },
    { sent: "ghs_wrong", status: 1 },
  ])("is installed from and pushed to only with the step's token", async ({ sent, status }) => {
    const repo = scene("push-wait-fix");
    const { checkout, remote } = repo;
    git(remote, "config", "http.receivepack", "true");
    writeFileSync(path.join(checkout, ".git/paseo-hub-checkout"), "");
    commit(checkout, "deps.txt");
    git(checkout, "push", "-q", remote, "main");
    const server = await privateRemote(path.dirname(remote), TOKEN);
    const served = (step: string) =>
      scriptOf("push-wait-fix", step).replace(
        "https://github.com/acme/webapp.git",
        `${server.url}/remote.git`,
      );
    try {
      const installed = await runWithToken(served("install"), repo, sent);
      assert.equal(installed.status === 0, status === 0, installed.stdout);
      commit(checkout, "work.txt");

      const pushed = await runWithToken(served("push"), repo, sent);

      assert.equal(pushed.status === 0, status === 0, pushed.stdout);
      const branches = git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads");
      assert.equal(branches.includes("hub/task-"), status === 0);
    } finally {
      await server.close();
    }
  });
});

describe("the weekly update's waiting step", () => {
  /** The step with a `gh` that prints the open update pull requests it is told to. */
  function waiting(open: string) {
    const bin = mkdtempSync(path.join(tmpdir(), "workflow-template-gh-"));
    directories.push(bin);
    writeFileSync(path.join(bin, "gh"), `#!/bin/sh\nprintf '%s' "$OPEN"\n`, { mode: 0o755 });
    return spawnSync("/bin/sh", ["-c", scriptOf("weekly-dependency-update", "waiting")], {
      encoding: "utf8",
      env: { ...process.env, OPEN: open, PATH: `${bin}:${process.env["PATH"] ?? ""}` },
    });
  }

  it("lets the run go on when no update is open", () => {
    assert.equal(waiting("").status, 0);
  });

  it("stops the run and names the open update", () => {
    const result = waiting("https://github.com/acme/webapp/pull/4");

    assert.equal(result.status, 1);
    assert.match(result.stdout, /^waiting: .*\nhttps:\/\/github\.com\/acme\/webapp\/pull\/4$/mu);
  });
});
