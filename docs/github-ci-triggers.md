# CI triggers

`github.workflow_run_completed` starts a run when a GitHub Actions workflow finishes.

```yaml
name: fix-red-ci
enabled: true
on:
  github.workflow_run_completed:
    connection: github
    filters:
      repo: acme/app
      conclusions: [failure, timed_out]
      branches: [main]
      workflows: [CI]
      from_users: ["*"]
      max_consecutive_failures: 3
run:
  target:
    daemon: my-daemon
    cwd: /workspace/app
  max_runtime: 30m
  idle_timeout: 5m
  agent: codex
  prompt: |
    CI failed. Fix it.
    ${{ paseo.context }}
```

## GitHub App setup

The App needs the **Actions: Read-only** repository permission and the **Workflow run** event. An
App created before this trigger existed has neither: add both in the App's settings, then accept the
new permission on the installation. Without the permission, deliveries are recorded as
"Configuration unavailable" and no run starts.

## Filters

| Filter                     | Meaning                                                                   |
| -------------------------- | ------------------------------------------------------------------------- |
| `conclusions`              | Required. Which results start a run.                                      |
| `branches`                 | Exact branch names. Omit for any branch.                                  |
| `workflows`                | Exact workflow names. Omit for any workflow.                              |
| `from_users`               | Required. GitHub logins of the sender who caused the run.                 |
| `max_consecutive_failures` | Loop guard, 1 to 50. Defaults to 3.                                       |
| `number`                   | One pull request or issue number. Works on any GitHub event that has one. |

A run from a fork's code never matches `"*"`. It matches only when `from_users` names its sender.

## Loop guard

An agent that pushes a fix which also fails would start itself again. Before starting a run for a
`failure`, `timed_out` or `startup_failure`, Hub counts the failures in a row for the same
workflow, branch and GitHub event, back to the last success. Past the limit, nothing starts until
the workflow passes on that branch. Canceled and skipped runs neither count nor reset it.

The guard is per workflow. Several workflows failing on one commit start one run each.

## Context

`paseo.context` has `github.workflow_run` with `name`, `conclusion`, `branch`, `head_sha`, `url`,
`id`, `attempt`, `event`, `consecutive_failures` and `failed_jobs` (name, URL and failed
steps). When GitHub links the run to a pull request, `github.item` names it, and
`progress_message` and conversation continuation use that pull request.

Branch, workflow, job and step names are written by whoever pushed the code. Treat them as data.
