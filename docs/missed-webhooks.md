# Missed GitHub events

GitHub does not send a failed webhook again by itself
([docs](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)), so
an event sent while Hub is restarting or unreachable would be lost. Hub asks for it again.

A minute after it starts, and then every 10 minutes, Hub reads its GitHub App's delivery log and
requests redelivery of each event which failed every time and which Hub does not hold. This uses the
App's own key and needs no added permission.

- Only events first sent in the last 24 hours, so a long outage does not replay days of work.
- At most 50 requests at a time and 200 in a day, newest events first. A restart resets the day's
  count.
- At most 3 attempts for one event.
- A redelivery keeps its delivery id, and Hub stores an event once per id, so one which did arrive
  does not start a second run.

The GitHub card under **Connections** says how many events were recovered, or could not be, in the
last day. Hub keeps that count in memory, so it starts again after a restart. Each delivery id is
also in the server log.

Slack, Discord, Linear and signed webhooks depend on the sender's own retries.
