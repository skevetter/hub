# Multi-step triggers

A trigger can run several steps in order when its event arrives. Each step is an agent prompt or a
shell script. Use `run` for one step and `steps` for two or more. A document has one of them,
never both.

## YAML

Put the target at the top level of the document. Every step runs on that daemon and in that
directory.

```yaml
name: build-check
on:
  manual.run:
    filters:
      from_users: [alice]
target:
  daemon: your-daemon
  cwd: /workspace/app
max_runtime: 3h
steps:
  - id: build
    script: npm ci && npm run build
    max_runtime: 15m
  - id: review
    agent: { provider: codex, mode: full-access }
    prompt: Review the build log in the output tail.
    output:
      schema:
        type: object
        properties:
          verdict: { enum: [ok, fix] }
        required: [verdict]
  - id: fix
    if: "${{ steps.review.outputs.verdict == 'fix' }}"
    agent: { provider: codex, mode: full-access }
    prompt: Fix the problems from the review.
```

A document with `run` is unchanged. It is the same as one step with the id `run`, and its target
stays inside `run`. Existing triggers, their saved text, and their hashes do not change.

## Running on one of several daemons

`target.daemon` takes a name, or a list of 2 to 5 names in order of preference. It works in a
`run` target too.

```yaml
target:
  daemon: [vps, laptop]
  cwd: /workspace/webapp
```

Each step chooses its daemon when it is about to start:

1. A step that continues a conversation goes to the daemon holding it, and waits for that daemon
   if it is offline, even when the list no longer names it. When Hub is about to
   [start a fresh agent](run-payload-retention.md) for the conversation, there is nothing to stay
   beside, and the step is placed by the rules below.
2. Otherwise it stays on the daemon an earlier step of the run used, so it finds that step's files.
3. Otherwise it takes the first listed daemon that can take work now.
4. With none available it waits for any of them, checking every 30 seconds.

If the daemon an earlier step used has gone away, the next step runs on another listed one, which
does not have that step's files. List several only when each step can cope with that, for example
by working from a pushed branch.

`cwd` and `worktree` are the same on every listed daemon, so the directory has to exist on each.
Once a step has been sent to a daemon it stays there: a daemon that refuses the agent's settings
at launch fails the step instead of trying the next. Saving checks the agents against every
listed daemon that is connected, and is refused when none is.

Daemons rarely offer the same models. Leave `model` out of `agent` (in the form, pick the
provider's **default model**) and whichever daemon runs the step uses its own default. A named
`model` has to be offered by every listed daemon.

In the trigger form, **Add a fallback daemon** adds to the list. The run page names the daemon the
latest agent step ran on, what it was chosen from, and which earlier ones were offline. Releases before this one cannot read it, so disable such a trigger
before rolling Hub back past this release.

## Rules

| Rule             | Detail                                                                                               |
| ---------------- | ---------------------------------------------------------------------------------------------------- |
| `run` or `steps` | Exactly one. Both, or neither, is refused.                                                           |
| Step count       | 1 to 20. A longer list is refused at `steps`.                                                        |
| `target`         | Top level, with `steps`. A step with its own `target` is refused. With `run`, target stays in `run`. |
| `id`             | Required on every step. Letters, digits, `_` and `-`. Unique within the trigger.                     |
| Step kind        | `script`, `request` or `wait`. A step with none of these is an agent step with `agent` and `prompt`. |
| `if`             | Optional. Skips the step when it is false. It may read `steps.<id>.outputs` of earlier steps.        |
| `continuation`   | Per agent step, opt in. A step without one starts a new agent. No document-level `continuation`.     |
| Script output    | Later steps read `steps.<id>.outputs.exit_code` and `output_tail`, but not where authority is set.   |
| Reply            | `reply_message` adds the reply output to the last agent step only.                                   |

A step accepts the fields `run` accepts for its kind, except `target`. A script step refuses the
same agent options as a script `run`. See [script actions](script-actions.md). A step can also send an [HTTP request](http-request-step.md) or a [notification](notify-step.md), or [wait](wait-step.md) for an approval or a fixed time. An agent step can be given [MCP servers](agent-mcp-servers.md). A `worktree` under
`target` works with script steps too, and then the whole run shares it. See
[A worktree for each run](#a-worktree-for-each-run).

## A worktree for each run

With a `worktree` under `target` and at least one script step, each run gets one new git worktree
of `cwd`, and every script and agent step of the run works in it. `cwd` stays an ordinary clone:
runs never touch its files or the branch it has checked out, and two runs can work at the same time.
Worktrees share Git metadata with the clone.

When you start a trigger from a [template that pushes code](github-ci-triggers.md#templates-and-lean-runs),
choose **A fresh worktree for each run** or **A dedicated checkout**. Hub defaults to the worktree
if the selected daemon has granted `workspace.manage`. Saved triggers do not change.

```yaml
target:
  daemon: devbox
  cwd: /home/me/webapp
  worktree:
    mode: branch-off
    newBranch: hub/${{ paseo.execution.id }}
    base: main
steps:
  - id: install
    script: npm ci
  - id: fix
    agent: { provider: claude, mode: acceptEdits }
    prompt: Fix the failing test and commit.
  - id: test
    script: npm test
```

- `mode` must be `branch-off` and `base` is required. The worktree starts from that branch of the
  clone as it is on the host, never from a branch an event names. To work on an event's commit,
  fetch and check it out in a step.
- The daemon must grant `workspace.manage`, besides what script steps need. It lets this Hub
  create, open and remove workspaces and worktrees on that host. Hub grants nothing itself. A run
  without it fails before its first step and names the command:
  `paseo hub permissions grant workspace.manage`.
- The worktree starts without the clone's installed dependencies or ignored files. Set up what
  the run needs there. The worktree's setup commands (`paseo.json`) run first. The first step
  waits for them, up to 15 minutes. When they fail, the run fails with their message and no step runs.
  Templates that push keep an `install` step for the command you give them.
- When the run ends, however it ends, Hub removes the directory, **with anything uncommitted in
  it**. A removal that fails is tried again when the daemon reconnects, when Hub restarts, and about
  once a minute. Push what you want to keep in a step.
- `continuation` is refused, because the next run has another directory.
- An agent step with `auto_archive: false` keeps the directory after the run. Remove it in Paseo.
- A daemon that no longer has the worktree fails the step with `worktree_missing`. Hub does not
  make another for the same run; run the trigger again.

**Branches stay.** Removing a worktree leaves its branch in the clone. To delete the branches of
ended runs, run this in `cwd` on the host. Git skips any branch a worktree still has checked out.
`-D` deletes commits you never pushed.

```sh
git for-each-ref --format='%(refname:short)' 'refs/heads/hub/' | xargs -r git branch -D
```

**Rolling back.** Hub releases before shared worktree support refuse a `worktree` with a script step.
Before rolling back that far, move such triggers to a dedicated checkout, restore checkout
protection and a concurrency limit of one, and remove any worktree directories of runs that were
in progress.

## When a step fails

A step that fails or times out stops the run, unless its `retry` has an attempt left and the
failure is one it retries. Later steps do not start. There is no continue-on-failure option. A step
skipped by `if` does not stop the run.

- To try a step again after a passing failure, such as an offline daemon or a 503, see
  [retrying a failed step](retry.md).
- To run a range of steps again until a check passes, see [repeating steps](repeat.md).

`max_runtime` at the top level is the deadline for the whole run. When you leave it out, the run gets the
sum of its steps' deadlines, up to the 24 hour limit every deadline has. Each step keeps its own
`max_runtime`, `idle_timeout` and `startup_timeout`. Any of them ending the run records
`timed_out`.

While an agent keeps working, Hub writes its idle deadline at most once every 15 seconds, or every
quarter of `idle_timeout` if that is shorter, and stores it that much later. An agent that goes
quiet can therefore be timed out up to one such interval after `idle_timeout`.

To stop several runs of one trigger from going at once, set a
[concurrency limit](concurrency.md).

## Continuation

Follow-up replies continue a step only when that step says so. In a `steps` list, an agent step without
`continuation` starts a new agent every time. Set `continuation: { mode: conversation }` or
`continuation: { mode: key, key: ... }` on a step to continue an earlier conversation.

`run` is different: it keeps `continuation: conversation` as its default. So a one-item `steps` list
without `continuation` behaves like `run` with `continuation: new`.

Steps that continue the same conversation share one agent session, and a session only accepts steps that
match in agent, `env`, `github`, `background`, output schema and allowed outputs. Hub refuses a document
where two such steps differ, at `steps.N.continuation`, and says which fields differ. Give one step
`continuation: new` or a different key. Each event is checked on its own, after the reply tool a chat event adds
to the last agent step is applied. A key written with inputs or event data is checked when the step dispatches.
A key written as a template is compared by its text when it reads nothing from the event.
A conversation key belongs to the project, not to one trigger: two triggers in the same project that use
the same key and match in the fields above share one session. On Slack, Discord, Linear and GitHub events the reply output is added to the last
agent step, so two steps that both use `continuation: conversation` always differ there.

## Choosing between agents

A step can use `agent.select` with `choices`, as `run` does. Hub keeps one table of named agents for
the trigger, so every step that uses `choices` must list the same ones. A step whose choices differ is
refused at `steps.N.agent.choices`. Steps with an inline `agent` are not affected.

## Step output

A later step reads an earlier step with `${{ steps.<id>.outputs.<field> }}`. The earlier step must
declare `output.schema`, and only earlier steps can be read. The compiler checks both when you save.
If the earlier step was skipped by `if`, a step that reads its output fails instead of running with an empty value.

## Editing in the form

The form edits `run` and `steps` documents and leaves comments and keys it does not own untouched.
A document that uses YAML anchors and aliases is edited conservatively: a change that would make an
alias point at a different anchor, or leave it without one, is refused and the document is not
changed. For example, adding a step and editing an aliased field in one save is refused; save the two
edits separately, or edit the anchor and alias in YAML.

## Errors

Validation errors name the place in the document: `steps.1.if`, `steps.0.id`, `target.daemon`. With
`run`, they name `run...` as before.
