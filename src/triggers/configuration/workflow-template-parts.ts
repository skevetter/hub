/** Text shared by the workflow templates. It is written into the document, for the reader to edit. */

import type { WorkflowTemplate } from "./workflow-templates.js";

export function indent(text: string, spaces: number): string {
  const margin = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => (line === "" ? line : `${margin}${line}`))
    .join("\n");
}

export const GITHUB_HOSTS = [
  "github.com",
  "api.github.com",
  '"*.actions.githubusercontent.com"',
  '"*.blob.core.windows.net"',
];

const CLONE_STATE = ["HEAD", "index", "info", "logs", "packed-refs", "refs"]
  .map((name) => `"{{CWD}}/.git/${name}"`)
  .join(", ");

/**
 * A Claude agent held to its checkout. The `extraArgs` also keep the run cheap: the daemon user's
 * MCP servers, skills and unused tools are never loaded into the agent's context.
 */
export function claudeAgent({
  edits = true,
  hosts = GITHUB_HOSTS,
  worktree = false,
}: { edits?: boolean; hosts?: readonly string[]; worktree?: boolean } = {}): string {
  const tools = edits ? "Bash,Read,Edit,Write,Glob,Grep" : "Bash,Read,Glob,Grep";
  const read = worktree ? '"{{CWD}}/.git"' : '"{{CWD}}"';
  let write = "";
  if (!edits) write = `\n        denyWrite: [${worktree ? '"~/", "{{CWD}}/.git"' : '"{{CWD}}"'}]`;
  else if (worktree) {
    write = `\n        allowWrite: ["{{CWD}}/.git/objects", "{{CWD}}/.git/worktrees"]
        # The sandbox opens a worktree's whole Git directory. These are the clone's own branches.
        denyWrite: [${CLONE_STATE}]`;
  }
  return `agent:
  provider: claude
  mode: acceptEdits
  options:
    # Commands run in a sandbox that reaches only these hosts. Add a package registry if needed.
    # The daemon host needs bubblewrap and socat for it.
    sandbox:
      enabled: true
      failIfUnavailable: true
      autoAllowBashIfSandboxed: true
      allowUnsandboxedCommands: false
      network:
        strictAllowlist: true
        allowedDomains: [${hosts.join(", ")}]
      filesystem:
        # Nothing else under the home directory is readable. Add your toolchain if it lives there.
        denyRead: ["~/"]
        allowRead: [${read}]${write}
    allowedTools: [Bash]
    disallowedTools: [AskUserQuestion, WebFetch, WebSearch, Skill, Task, mcp__paseo]
    # A lean start, so a run costs less: no project settings, only the trigger's own MCP servers,
    # no skills, none of the daemon's Paseo tools and only these tools. To get one back, remove
    # its line or name.
    extraArgs:
      setting-sources: user
      strict-mcp-config: null
      disable-slash-commands: null
      tools: ${tools}`;
}

export function githubToken(permissions: string): string {
  return `github:
  connection: "{{CONNECTION}}"
  repositories: ["{{REPOSITORY}}"]
  permissions:
${indent(permissions, 4)}`;
}

export const UNATTENDED = `This run is unattended and nobody can answer a question. Do not use memory tools,
skills or subagents.`;

export const COMMIT = `Commit, staging the files you changed by name, with
\`git -c commit.gpgsign=false -c user.name="Paseo Hub" -c user.email=paseo-hub@localhost commit\`.
Write a subject that says what changed, using type(scope): subject when the repository's history
uses Conventional Commits. Put all your changes in one commit. Do not include tracker IDs. Do not push: a later step does that.`;

export const FETCH = `git -c credential.helper='!gh auth git-credential' fetch`;

export const FINISH = `Then call the Hub finish tool (finish_execution) and stop.`;

/**
 * Git with the step's \`GH_TOKEN\` as its only credential. It runs in a repository the script has
 * just made, so no setting of the checkout can send the token anywhere else.
 */
const REMOTE_GIT = `remote_git() {
  git -C "$clean" -c credential.helper= \\
    -c credential.helper='!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f' "$@"
}`;

/** What a push step prints when the agent committed nothing, so a later step can be skipped. */
const NOTHING_PUSHED = "nothing to push";

/** Git cannot push from a shallow clone, and says so only in a warning above an unrelated error. */
const SHALLOW_REFUSAL =
  "refused: this checkout is a shallow clone, and a push needs a full one. In it, run: git fetch --unshallow";

const SIGN_COMMITS = `node - "$clean" "$from" "$head" "$staging/signed" <<'NODE'
const { execFileSync, spawnSync } = require("node:child_process");
const [cwd, from, head, ref] = process.argv.slice(2);
const git = (...args) => execFileSync("git", args, { cwd });
const refuse = (reason) => {
  console.error("refused: " + reason);
  process.exit(1);
};
const api = (path, body) => {
  const result = spawnSync("gh", [
    "api", "--hostname", "github.com", "--method", "POST", "repos/{{REPOSITORY}}/" + path,
    "--input", "-",
  ], { cwd, input: JSON.stringify(body), encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  return JSON.parse(result.stdout);
};

let parent = from;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
for (const sha of git("rev-list", "--reverse", from + ".." + head).toString().trimEnd().split("\\n")) {
  const raw = git("cat-file", "commit", sha);
  const tree = raw.toString("ascii", 5, raw.indexOf(10));
  let message;
  try {
    message = decoder.decode(raw.subarray(raw.indexOf("\\n\\n") + 2));
  } catch {
    refuse("commit " + sha + " does not have a UTF-8 message");
  }
  const signed = api("git/commits", { message, tree, parents: [parent] });
  if (signed.verification?.verified !== true) refuse("GitHub did not verify commit " + sha);
  if (signed.tree?.sha !== tree) refuse("GitHub changed the tree of commit " + sha);
  if (!/^[0-9a-f]{40}$/.test(signed.sha) ||
      signed.parents?.length !== 1 || signed.parents[0].sha !== parent) {
    refuse("GitHub returned an unexpected commit for " + sha);
  }
  parent = signed.sha;
}
api("git/refs", { ref, sha: parent });
process.stdout.write(parent);
NODE
`;

const PUSH_REMOTE = `${REMOTE_GIT}
push_remote() {
  out=$(remote_git push -q "$remote" "$@" 2>&1) || { printf '%s\\n' "$out"; return 1; }
}
clear_staging() {
  [ -n "$staging" ] || return 0
  push_remote ":$staging/objects" ":$staging/signed" ||
    { echo "could not remove the temporary refs"; return 1; }
  staging=
}`;

/** \`before\` sets \`fix\`, the branch to publish, and \`from\`, the commit the work must build on. */
export function pushScript(
  before: string,
  { failWithoutCommit }: { failWithoutCommit?: string } = {},
): string {
  const nothing =
    failWithoutCommit === undefined
      ? `{ printf '${NOTHING_PUSHED}'; exit 0; }`
      : `refuse "${failWithoutCommit}"`;
  return `set -eu
refuse() { echo "refused: $1"; exit 1; }
checkout_git() (
  unset GH_TOKEN
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"
)
remote=https://github.com/{{REPOSITORY}}.git
${PUSH_REMOTE}
clean=$(mktemp -d)
staging=
trap 'status=$?; clear_staging || status=1; [ "$status" = 0 ] || cat "$clean/errors"; rm -rf "$clean"; exit "$status"' EXIT
trap 'exit 1' HUP INT TERM
# The step's output is the branch name, and a terminal merges warnings into it.
exec 2>"$clean/errors"
git init -q --bare --template= "$clean"
[ "$(checkout_git rev-parse --is-shallow-repository)" = false ] ||
  { echo "${SHALLOW_REFUSAL}"; exit 1; }
checkout_git -C "$clean" fetch -q --no-tags "$PWD" HEAD
head=$(git -C "$clean" rev-parse FETCH_HEAD)
${before}
from=$(git -C "$clean" rev-parse --verify --quiet --end-of-options "$from^{commit}") ||
  refuse "the starting commit is missing"
[ "$head" != "$from" ] || ${nothing}
git -C "$clean" merge-base --is-ancestor "$from" "$head" ||
  refuse "the commit does not build on the starting one"
[ -z "$(git -C "$clean" rev-list --max-count=1 --merges "$from..$head")" ] ||
  refuse "merge commits cannot be signed by this step"
[ -z "$(git -C "$clean" log --format= --name-only "$from..$head" -- .github)" ] ||
  refuse "the commits change .github"
git check-ref-format "refs/heads/$fix" || refuse "invalid branch name"

nonce=$(node -p 'require("node:crypto").randomUUID()')
staging="refs/paseo-hub/$nonce"
push_remote "$head:$staging/objects"
signed=$(
${SIGN_COMMITS})
remote_git fetch -q --no-tags "$remote" "$staging/signed"
[ "$(git -C "$clean" rev-parse FETCH_HEAD)" = "$signed" ] ||
  refuse "the temporary signed ref moved"
clear_staging
snapshot() {
  git -C "$clean" log --no-show-signature --reverse -z --format='%T%n%B' --encoding=none "$from..$1"
}
snapshot "$head" >"$clean/original"
snapshot "$signed" >"$clean/replacement"
cmp -s "$clean/original" "$clean/replacement" || refuse "GitHub changed a commit tree or message"

push_remote "$signed:refs/heads/$fix"
# The trees are unchanged, so move HEAD without touching files, the index, or a local branch.
printf '%s\\n' "$signed" "^$head" | git -C "$clean" pack-objects -q --stdout --revs >"$clean/signed.pack"
checkout_git unpack-objects -q <"$clean/signed.pack"
checkout_git update-ref --no-deref HEAD "$signed" "$head"
printf '%s' "$fix"`;
}

/**
 * Puts the checkout on a branch the user trusts and installs its dependencies, outside the agent's
 * sandbox. It never runs on a commit an agent or an event chose: install scripts would then run
 * with the daemon user's access. In a dedicated checkout, \`git clean -x\` removes anything an
 * earlier run left behind, so the checkout must be marked as this trigger's own.
 *
 * The step needs \`github\` with contents read. The token is used only in a new repository, and is
 * gone from the environment before the install command runs.
 */
function installScript(ref: string, worktree: boolean): string {
  const guard = worktree
    ? `[ "$(g config --get extensions.refstorage || true)" != reftable ] ||
  { echo "refused: a reftable clone keeps its branches where the agent can write. Use a dedicated checkout"; exit 1; }
[ "$(cd "$(g rev-parse --absolute-git-dir)" && pwd -P)" != "$(cd "$(g rev-parse --git-common-dir)" && pwd -P)" ] ||
  { echo "refused: this checkout is not a linked worktree"; exit 1; }
# The agent's sandbox protects this file, and breaks Git there if it is missing.
refs=$(g rev-parse --git-common-dir)/packed-refs
[ -f "$refs" ] || : >"$refs"
`
    : `marker=$(g rev-parse --absolute-git-dir)/paseo-hub-checkout
[ -f "$marker" ] || {
  echo "refused: this checkout is not marked as the trigger's own. Runs delete its uncommitted"
  echo "changes and its untracked and ignored files. If that is safe, run: touch '$marker'"
  exit 1
}
`;
  return `set -eu
g() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
${guard}[ "$(g rev-parse --is-shallow-repository)" = false ] ||
  { echo "${SHALLOW_REFUSAL}"; exit 1; }
clean=$(mktemp -d)
trap 'rm -rf "$clean"' EXIT
git init -q --bare "$clean"
${REMOTE_GIT}
git -C "$clean" fetch -q --no-tags "$PWD" HEAD
remote_git fetch -q --no-tags https://github.com/{{REPOSITORY}}.git ${ref}
git -C "$clean" update-ref refs/heads/install FETCH_HEAD
unset GH_TOKEN
g fetch -q --no-tags "$clean" install
g checkout -q --detach -f FETCH_HEAD
${worktree ? "" : "g clean -qfdx\n"}# The repository's own install command. Its output is kept only if it fails.
log=$(mktemp)
( {{INSTALL_COMMAND}} ) >"$log" 2>&1 || { tail -n 40 "$log"; rm -f "$log"; exit 1; }
rm -f "$log"`;
}

/** `from` for work that started at the tip of the base branch, which may have moved since. */
export const FROM_BASE_BRANCH = `remote_git fetch -q --no-tags "$remote" {{BASE_BRANCH}}
from=$(git -C "$clean" merge-base FETCH_HEAD "$head") || refuse "the commit shares no history"
[ -n "$(git -C "$clean" rev-list "FETCH_HEAD..$head")" ] || from=$head`;

export function draftPullRequest(
  body: string,
  condition = `steps.push.outputs.output_tail != '${NOTHING_PUSHED}'`,
): string {
  return `- id: title
  if: "\${{ ${condition} }}"
${indent(
  [
    script(`set -eu
clean=$(mktemp -d)
trap 'rm -rf "$clean"' EXIT
git init -q --bare "$clean"
git -C "$clean" fetch -q --no-tags "$PWD" HEAD
subject=$(git -C "$clean" log -1 --format=%s FETCH_HEAD)
node -e 'process.stdout.write(Array.from(process.argv[1]).slice(0, 120).join(""))' -- "$subject"
`),
    "max_runtime: 1m",
  ].join("\n"),
  2,
)}
- id: pull-request
  if: "\${{ ${condition} }}"
${indent(githubToken("contents: read\npull_requests: write"), 2)}
  request:
    method: POST
    url: "https://api.github.com/repos/{{REPOSITORY}}/pulls"
    headers:
      accept: application/vnd.github+json
      authorization: "Bearer \${{ paseo.connections.{{CONNECTION}}.token }}"
    body:
      title: "\${{ steps.title.outputs.output_tail }}"
      head: "\${{ steps.push.outputs.output_tail }}"
      base: "{{BASE_BRANCH}}"
      draft: true
      body: ${JSON.stringify(body)}
  max_runtime: 30s`;
}

export const NEEDS = {
  claude: "A Claude agent on the daemon, and bubblewrap and socat on its host for the sandbox",
  checkout: "A checkout of the repository that only this trigger uses, with nothing uncommitted",
  install: "Node on the daemon host, and whatever your install command uses",
  gh: "git and the GitHub CLI (gh) on the daemon host",
  scripts: "The daemon's permission for Hub to run scripts (workspace.read and workspace.write)",
  push: "A GitHub connection with Contents write. Only the push steps get it, for this repository",
  pullRequest:
    "Contents read and Pull requests write on the GitHub connection, for the draft pull request",
  workflows:
    "A check of which workflows run on any new branch: they run with their secrets on the agent's code",
} as const;

export const prompt = (...parts: string[]) => `prompt: |-\n${indent(parts.join("\n"), 2)}`;

export const TARGET = `target:
  daemon: "{{DAEMON}}"
  cwd: "{{CWD}}"`;

export const step = (...parts: string[]) => indent(parts.join("\n"), 4);

export const script = (text: string) => `script: |\n${indent(text, 2)}`;

export const ONE_AT_A_TIME = `concurrency:
  limit: 1
  when_full: queue`;

const BASE = '"{{BASE_BRANCH}}"';
const WORKTREE_TARGET = `${TARGET}
  worktree:
    mode: branch-off
    newBranch: "hub/\${{ paseo.execution.id }}"
    base: ${BASE}`;

export interface PushCheckout {
  concurrency: string;
  target: string;
  install: string;
  agent: typeof claudeAgent;
  fetch: string;
}

export function pushTemplate(
  template: Omit<WorkflowTemplate, "yaml" | "worktreeYaml"> & {
    yaml: (checkout: PushCheckout) => string;
  },
  dedicatedRef = BASE,
): WorkflowTemplate {
  const { yaml, ...metadata } = template;
  const install = (ref: string, worktree: boolean) => `- id: install
${step(githubToken("contents: read"), script(installScript(ref, worktree)), "max_runtime: 10m")}`;
  return {
    ...metadata,
    yaml: yaml({
      concurrency: `${ONE_AT_A_TIME}\n`,
      target: TARGET,
      install: install(dedicatedRef, false),
      agent: claudeAgent,
      fetch: FETCH,
    }),
    worktreeYaml: yaml({
      concurrency: "",
      target: WORKTREE_TARGET,
      install: install(BASE, true),
      agent: (options) => claudeAgent({ ...options, worktree: true }),
      fetch: `${FETCH} --no-tags --no-auto-maintenance --refmap=`,
    }),
  };
}
