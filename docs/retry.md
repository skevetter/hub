# Retrying a failed step

`retry` tries an agent, script or request step again after it fails for a passing reason, such as
a daemon that restarted or a service that answered 503. A wait step has no `retry`. It is rejected
when the trigger is saved.

```yaml
- id: notify
  request:
    method: POST
    url: https://service.example/hooks/deploy
  retry:
    max: 2
    delay: 30s
    on: transient
```

| Key     | Meaning                                                                                              |
| ------- | ---------------------------------------------------------------------------------------------------- |
| `max`   | Extra attempts after the first, from 1 to 5.                                                         |
| `delay` | The wait before the first retry, from `5s` to `1h`, default `30s`. It doubles each time, up to `1h`. |
| `on`    | `transient` (default) or `any`.                                                                      |

`retry` is only available on steps in a `steps` list.

## What counts as a passing reason

| Step    | Retried with `on: transient`                                                                                              |
| ------- | ------------------------------------------------------------------------------------------------------------------------- |
| Agent   | The daemon restarted, went offline or could not be reached, or the agent did not start within `startup_timeout`.          |
| Script  | The daemon was not connected when the script was to start.                                                                |
| Request | Hub restarted while sending it, the service was not reached, it timed out, or it answered 408, 429, 500, 502, 503 or 504. |

A daemon restart is recognised when Hub reconnects and finds the step's agent closed. An agent
closed or crashed while Hub was connected is not retried (`agent_interrupted`).

Everything else is the step's own answer: a non-zero exit, another 4xx, an agent that ends its run
as failed, a missing structured output, `idle_timeout`, an agent's `max_runtime`, or a permission
nobody answered. Hub cannot tell a model provider's overload or rate limit from any other agent
failure, so it does not retry one.

`on: any` retries every failure and timeout of the step. Stopping the run, a rejected approval, the
[trigger limits](limits.md) and the run's own deadline still end it.

## A retry can repeat an action

Nothing is retried unless the step has `retry`. A failed attempt may already have pushed, commented
or called another service before it failed, and the next one can do it again. Add `retry` only where
that is acceptable.

An interrupted or timed out `POST` may have reached the service. Add `retry` only to a request that
is safe to send again, or that carries an idempotency key.

## How a retried run behaves

- The run stays running while it waits. Stopping it drops the waiting attempt.
- A retried agent step is a new execution. With `continuation` it continues the same conversation.
- A failed attempt that is retried sends no failure reply and no alert. Only the final outcome does.
- Each attempt costs what it costs, and `limits.run_cost_usd` is checked before the next one starts.
- Retries happen inside the run's deadline. When the trigger sets no `max_runtime`, the deadline
  counts every attempt and delay, up to 24 hours.
- In a [repeat](repeat.md), attempts start again at 1 in each pass, and `previous()` reads the last
  attempt of the pass before.

The run page shows which attempt a step is on and why the earlier ones failed. In the
[runs API](public-api.md) each step has `attempt`, and `?history=true` includes the earlier ones.
