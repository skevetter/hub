# Notify step

A notify step sends one message to the trigger's alert destination. Use it to end a run that no
chat started, such as one from a schedule or a monitor, by sending its answer to your phone.

```yaml
steps:
  - id: look
    agent:
      provider: codex
      mode: full-access
    prompt: Check the service and say in two lines what you found.
    output:
      schema:
        type: object
        properties:
          summary: { type: string }
        required: [summary]
  - id: tell
    notify:
      message: ${{ steps.look.outputs.summary }}
```

| Field            | Meaning                                                                    |
| ---------------- | -------------------------------------------------------------------------- |
| `id`, `if`       | As on any step.                                                            |
| `notify.message` | What to send. It may read what a [request body](http-request-step.md) may. |

It is written under `steps`, and edited in the trigger form or as YAML.

## Where it goes

The message goes where the trigger's [alerts](alerts.md) go: the organization's destination, or
the trigger's own when it has one. The trigger names no destination or address, so the step reaches
nothing that an owner or admin has not chosen. If the trigger's alerts are off, or no destination
is set, the step fails and says so under the run. Saving such a trigger is allowed.

A webhook receives the JSON that alerts send, with `"event": "notify"`, the run's `id` and the
trigger's `name`. Mentions do not ping anyone. A message longer than 1,900 characters is cut.

## Delivery

The message is sent once and is not retried. A refusal fails the run. If Hub restarts while sending,
the step fails as interrupted and is not repeated, because the message may have arrived.

A [test run](testing-a-trigger.md) sends the message.

## Rolling back

A Hub release older than this feature cannot read a trigger with a `notify` step. Before you roll
back past it, disable every trigger that has one.
