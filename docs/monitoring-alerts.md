# Alerts from a monitor

The **Look into a down service** template in the trigger editor takes an alert from Uptime Kuma or
Beszel. An agent checks the service from outside, reads the repository's recent commits and workflow
runs, and Hub sends a short diagnosis to the trigger's [alert destination](alerts.md) with a
[notify step](notify-step.md). It changes nothing, and it cannot read the server or its logs.

Both monitors send to the trigger's webhook URL, `https://<your Hub>/api/v1/hooks/down-service`,
with an [API key](webhooks.md#create-a-bearer-sender-key-in-organization-settings) that has **Send
events** only and the actor `monitor`. Use the Bearer key, not a signed webhook: Hub drops a signed
body it has seen before, so the next outage with the same text would be lost.

## Uptime Kuma

Add a notification of type **Webhook**:

- **Post URL:** the trigger's webhook URL.
- **Request body:** custom, with this template:

  ```liquid
  {"message": {{ msg | json }}, "monitor": {{ name | json }}, "status": "{% if heartbeatJSON.status == 1 %}up{% else %}down{% endif %}"}
  ```

- **Additional headers:** both are needed. Without the second, Uptime Kuma labels a custom body as
  form data and Hub refuses it.

  ```json
  { "Authorization": "Bearer <key>", "Content-Type": "application/json" }
  ```

A recovery is accepted and starts no run. The **Test** button sends `down`, so it starts a real run.

## Beszel

In Beszel's notification settings, add this webhook URL:

```text
generic://<your Hub>/api/v1/hooks/down-service?template=json&@Authorization=Bearer+<key>
```

Beszel sends a `title` and a `message` and no status, so its recovery also starts a run. The agent
reads it, finishes with nothing to report, and no message is sent.

## Limits

One run works on an alert at a time: for Uptime Kuma one per monitor, for Beszel one per alert
title. The same alert arriving again meanwhile is [skipped](concurrency.md#skipping-what-arrives-while-full)
and costs nothing. Hub answers that delivery with `422` and `Skipped: down-service is busy`, so the
monitor may log it as a failed notification. The template also allows 20 runs and $5 in 24 hours, shared by every service. A
service that keeps flapping can use them all, and alerts after that are rejected.

The agent's sandbox reaches GitHub and the one service host you enter. For more services, add their
hosts to `allowedDomains` in the YAML.

## What was checked

The bodies and the header settings above were captured from Uptime Kuma 2.5.13 and Beszel 0.21.2
sending to a test receiver, and Hub's webhook route accepts them. Beszel was captured over plain
HTTP, with `disabletls=yes` added to its URL.
