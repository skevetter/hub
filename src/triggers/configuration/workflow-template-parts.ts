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

/**
 * Pushes the agent's commit to a new branch with the step's short-lived token, from a new
 * repository so that no hook or setting in the checkout runs with it. It refuses changes to
 * .github. The step needs \`github\` with contents write. \`before\` sets `fix`, the branch to push, and `from`, the commit the work must add to.
 */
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
remote=https://github.com/{{REPOSITORY}}.git
clean=$(mktemp -d)
trap 'rm -rf "$clean"' EXIT
git init -q --bare "$clean"
${REMOTE_GIT}
[ "$(git rev-parse --is-shallow-repository)" = false ] ||
  { echo "${SHALLOW_REFUSAL}"; exit 1; }
git -C "$clean" fetch -q --no-tags "$PWD" HEAD
head=$(git -C "$clean" rev-parse FETCH_HEAD)
${before}
[ "$head" != "$from" ] || ${nothing}
git -C "$clean" merge-base --is-ancestor "$from" "$head" ||
  refuse "the commit does not build on the starting one"
[ -z "$(git -C "$clean" log --format= --name-only "$from..$head" -- .github)" ] ||
  refuse "the commits change .github"
out=$(remote_git push -q "$remote" "$head:refs/heads/$fix" 2>&1) ||
  { printf '%s\\n' "$out"; exit 1; }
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
