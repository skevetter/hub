# Wait step

A wait step holds a run until a person approves it, or for a fixed time. It runs no agent and no
script. Use it to check a plan before an agent applies it, or to leave time for something outside
Hub.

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

| Field                   | Meaning                                                                        |
| ----------------------- | ------------------------------------------------------------------------------ |
| `id`, `if`              | As on any step.                                                                |
| `wait.approval.message` | Optional. Shown to the person who decides. At most 2000 characters when built. |
| `wait.delay`            | How long to pause, from `1s` to `24h`.                                         |
| `max_runtime`           | Approval only. How long to wait for an answer. Defaults to `24h`.              |

A wait takes exactly one of `approval` or `delay`.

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

## Limits

No run lasts longer than 24 hours, including the time it waits. A default approval therefore ends
when the run's deadline does, and the run page shows it as a whole-run timeout. Give the approval a
shorter `max_runtime` if you want the step itself to time out.

A delay is added to the run's default deadline with one minute to spare. If you set a shorter
top-level `max_runtime`, the run times out during the delay.

A waiting run survives a restart of Hub. A delay that ended while Hub was down finishes when Hub
comes back.

## Rolling back

A Hub release older than this feature cannot read a trigger with a `wait` step. Before you roll back
past it, disable every trigger that has one.
