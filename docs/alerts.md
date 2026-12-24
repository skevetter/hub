# Alerts

Alerts tell an organization about work that needs a person, outside the dashboard. They are off
until an owner or admin saves a destination under **Settings, Alerts**: a Slack channel, a Discord
channel or an HTTPS webhook. A trigger's page can turn its own alerts off or send them elsewhere.

## What sends one

| Event                         | When                                        |
| ----------------------------- | ------------------------------------------- |
| A run failed or timed out     | Once, as soon as the run ends.              |
| A run is waiting for approval | Once per request unanswered for one minute. |
| A daemon is offline           | Once per outage, after five minutes.        |

Approval alerts read the run timeline, so they need `PASEO_HUB_RUN_TIMELINE=true`. A run that
still waits after two minutes fails, which sends the failure alert too. Daemon alerts go
to the organization's destination only. Nothing that happened before alerts were turned on is sent.

## Delivery

Each event is queued once in `alert_deliveries` and retried on the same schedule as a run's final
reply. A refusal that will not change, such as an unknown channel, is not retried. The settings page
shows the latest failure.

A webhook receives a JSON `POST` with `text` (Slack), `content` (Discord), `event`, `id`, `name` and
`url`. Only public addresses are reached and redirects are not followed.
