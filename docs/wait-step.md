# Wait step

A wait step holds a run until a person approves it, for a fixed time, or until the GitHub Actions
workflows of a commit finish. It runs no agent and no script. Use it to check a plan before an agent
applies it, to act on a CI result, or to leave time for something outside Hub.

Write it under `steps`, in the trigger's YAML or in the form editor. A single `run` cannot be a wait.

```yaml
name: plan-then-apply
on:
  manual.run:
    filters:
      from_users: [your-user]
target:
  daemon: your-daemon
  cwd: /workspace/webapp
steps:
  - id: plan
    agent:
      provider: codex
      mode: full-access
    prompt: Write a plan for the change. Do not edit files.
    output:
      schema:
        type: object
        properties:
          summary: { type: string }
        required: [summary]
  - id: approve
    wait:
      approval:
        message: "Apply this plan? ${{ steps.plan.outputs.summary }}"
    max_runtime: 4h
  - id: apply
    agent:
      provider: codex
      mode: full-access
    prompt: Apply the plan.
```

The **Plan, approve, apply** template in the trigger editor writes a trigger like this for Claude,
with the task as an input. It starts from a clean copy of the base branch in
[a fresh worktree or a dedicated checkout](github-ci-triggers.md#templates-and-lean-runs).
After approval, the agent commits and Hub pushes a `hub/task-*` branch and opens a draft pull
request. If the agent commits nothing, such as after a failed check, neither is created and the
run does not finish. A rejected approval pushes nothing.

| Field                   | Meaning                                                                        |
| ----------------------- | ------------------------------------------------------------------------------ |
| `id`, `if`              | As on any step.                                                                |
| `wait.approval.message` | Optional. Shown to the person who decides. At most 2000 characters when built. |
| `wait.delay`            | How long to pause, from `1s` to `24h`.                                         |
| `wait.github_checks`    | Wait for the workflows of a commit. See [CI checks](#ci-checks).               |
| `max_runtime`           | Approval and CI checks. Defaults to `24h` for an approval and `1h` for CI.     |

A wait takes exactly one of `approval`, `delay` or `github_checks`.

## Approval

Answer on the run's page, or with the [public API](public-api.md#answering-an-approval). An owner or
admin can answer any run. A member can answer a run they started. The first answer wins.

- **Approve.** The run continues. Later steps can read `steps.<id>.outputs.decision` (`approved`)
  and `steps.<id>.outputs.decided_by` (an email address, or the API key's actor).
- **Reject.** The run fails with `approval_rejected`.
- **No answer.** The step times out. Stopping the run cancels the wait.

Home counts waiting runs under "needs you", and Alerts sends one message for each.

The message can quote earlier step outputs, including the body an HTTP request returned. Every
member of the organization who can open the run sees it, so do not put a secret in it.

## CI checks

The **Push, wait for CI, fix once** template in the trigger editor uses this wait. Its agents commit
and script steps push, so the branch is named by Hub and no agent holds a token that can write.
If CI fails and the fix step commits nothing, the run fails and says that CI is still failing. A
pushed fix is not checked again; **Push and fix until CI passes** does that.

```yaml
steps:
  - id: push
    agent:
      provider: codex
      mode: full-access
    prompt: Fix the bug, commit on a new branch and push it. Report the full commit SHA.
    output:
      schema:
        type: object
        properties:
          sha: { type: string }
        required: [sha]
  - id: ci
    wait:
      github_checks:
        connection: github
        repo: acme/webapp
        ref: "${{ steps.push.outputs.sha }}"
    max_runtime: 45m
  - id: fix
    if: "${{ steps.ci.outputs.conclusion == 'failure' }}"
    agent:
      provider: codex
      mode: full-access
    prompt: "CI failed in ${{ steps.ci.outputs.failed }} on ${{ steps.ci.outputs.sha }}. Fix it."
```

| Field        | Meaning                                                                               |
| ------------ | ------------------------------------------------------------------------------------- |
| `connection` | Required. The slug of a GitHub connection of the organization. Written out.           |
| `repo`       | Required. `owner/name`. May read inputs and earlier outputs.                          |
| `ref`        | Required. A commit SHA or a branch name. May read inputs and earlier outputs.         |
| `workflows`  | Optional. Up to 20 workflow names. Only these count. Without it, every workflow does. |
| `poll`       | Optional. How often Hub reads GitHub, from `15s` to `5m`. Defaults to `30s`.          |

Later steps can read:

- `steps.<id>.outputs.conclusion`: `success`, `failure` or `none`.
- `steps.<id>.outputs.sha`: the commit that was checked. A branch is resolved once, at the first
  read, so a later push does not change what is checked.
- `steps.<id>.outputs.runs`: each run's `name`, `conclusion` and `url`.
- `steps.<id>.outputs.failed`: the names of the workflows that did not pass, separated by commas.

The step succeeds whatever CI concluded, so put the next action behind an `if`. `success` means every
run concluded `success`, `skipped` or `neutral`. A commit with no run after 5 minutes gives `none`,
which is also what a misspelled name in `workflows` gives.

Hub reads GitHub Actions only, not commit statuses or other CI systems. It takes the newest run of
each workflow for each event, so a passing pull request run does not hide a failed push run. It
looks at the runs that exist when it reads: a workflow that starts only after another one finishes
may be missed.

Hub mints the connection's token for each read and revokes it afterward. No step receives it. The
step can read the runs of any repository the connection's installation reaches, so take care when
`repo` comes from an event. The GitHub App needs **Actions: Read-only**, and **Contents: Read-only**
to resolve a branch.

The step fails with `github_checks_unavailable` when the connection cannot be used, when GitHub
refuses the read or does not know the repository or ref, or when a commit has more than 100 runs. An
outage or a rate limit does not fail it: Hub reads less often, up to every 5 minutes, until the step's
limit ends it.

## Limits

No run lasts longer than 24 hours, including the time it waits. A default approval therefore ends
when the run's deadline does, and the run page shows it as a whole-run timeout. Give the approval a
shorter `max_runtime` if you want the step itself to time out.

A delay is added to the run's default deadline with one minute to spare. If you set a shorter
top-level `max_runtime`, the run times out during the delay.

A waiting run survives a restart of Hub. A delay that ended while Hub was down finishes when Hub
comes back. A CI read that a restart cut off is made again, since reading changes nothing.

## Rolling back

A Hub release older than this feature cannot read a trigger with a `wait` step. Before you roll back
past it, disable every trigger that has one.

The same holds for `wait.github_checks` on a release older than CI checks: disable every trigger that
uses it before you roll back.
