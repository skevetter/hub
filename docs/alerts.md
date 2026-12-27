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

A trigger can also send its own message there with a [notify step](notify-step.md).

## Telegram

Use a dedicated Telegram bot for Hub alerts.

1. In Telegram, message [BotFather](https://t.me/BotFather), create a bot with `/newbot`, and
   save its bot token.
2. Add the bot to the chat and send a message in that chat. In a private chat, start the bot first.
3. Open `https://api.telegram.org/bot<BOT_TOKEN>/getUpdates` in a browser and find the chat's
   `id` in the response. If the bot uses a Telegram webhook, remove it before using `getUpdates`.
4. Under **Settings, Alerts**, choose **Webhook** and enter
   `https://api.telegram.org/bot<BOT_TOKEN>/sendMessage?chat_id=<CHAT_ID>`, replacing both
   placeholders. Save it, then use **Send now** under **Daily summary** to check it.

The address contains the bot token. Treat it as a secret, including the `getUpdates` address and
response, and share it only with people allowed to control the bot. If you add `parse_mode=HTML` to
the address, Hub escapes `<`, `>` and `&` in the message for Telegram's HTML parser. With
`parse_mode=Markdown` or `parse_mode=MarkdownV2`, Hub sends the message as written. Do not use
`MarkdownV2`: Telegram refuses Hub's own alerts and daily summary, which contain unescaped `.`, `(`
or `)`. With `Markdown`, it may refuse one with unbalanced marks, such as a trigger name with a
single `_`.

## Discord

For a Discord incoming webhook address, choose **Webhook** under **Settings, Alerts** and paste the
address. **Discord channel** is the other choice: it posts through a connected Discord bot to a
channel ID.

## Daily summary

**Daily summary**, under the same settings, sends one message a day to the organization's
destination: the last 24 hours of runs, their reported cost, which triggers did not finish, what
waits for a person, and which daemons are online. It is off until turned on, at 08:00 by default in
your browser's timezone, and turning alerts off removes it. No agent writes it, so it costs nothing.
**Send now** sends it once, to check the destination and the format.

The first two lines are always sent, so a day with no runs says "No runs." and a morning without a
message means the Hub is down. Test runs are counted apart, and their cost is included. A Hub which
was down at the time sends when it comes back, unless it is more than six hours late. A time the
clock skips for daylight saving is handled as a [scheduled trigger](scheduled-triggers.md) handles
it. Every trigger counts, whatever its own alert setting.

A webhook receives `kind: "daily_summary"` with the same facts as fields.

## Delivery

Each event is queued once in `alert_deliveries` and retried on the same schedule as a run's final
reply. A refusal that will not change, such as an unknown channel, is not retried. The settings page
shows the latest failure.

A webhook receives a JSON `POST` with `text` (Slack), `content` (Discord), `event`, `id`, `name` and
`url`. Only public addresses are reached and redirects are not followed.
