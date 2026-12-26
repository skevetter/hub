# Spending and failure limits

Triggers run unattended, on events anyone with access to a repository or channel can cause.
`limits`, at the top level of a trigger document beside `on`, stops one which spends too much or
keeps failing. Every key is optional. Without `limits`, nothing is limited.

```yaml
limits:
  daily_cost_usd: 10
  daily_runs: 50
  run_cost_usd: 3
  consecutive_failures: 3
```

| Key                    | Value                                                             |
| ---------------------- | ----------------------------------------------------------------- |
| `daily_cost_usd`       | 0.10 to 1000. What this trigger's runs may spend in 24 hours.     |
| `daily_runs`           | A whole number from 1 to 10000. Runs which may start in 24 hours. |
| `run_cost_usd`         | 0.10 to 1000. What one run may spend.                             |
| `consecutive_failures` | A whole number from 2 to 20. Runs in a row which did not finish.  |

All events of one trigger share the limits. In the trigger form these are the "Limits" fields. The
trigger page shows what has been used of them. Limits never apply to interactive sessions.

## Daily limits

"In 24 hours" is the last 24 hours, rolling. An event which arrives when a limit has been reached is
recorded as a rejected run, for example "Not started: deploy reached its limit of $10 in 24 hours".
A rejected run is not retried; [run it again](public-api.md#running-a-run-again) or wait for the
next event.

Cost is what each agent reports. Some agents report none, and they count as nothing: `daily_runs` is
the limit which works without cost data. A run's cost is only counted once its agent has reported
it, so runs which are already going can take the total past `daily_cost_usd`.

An agent stopped in the middle of a turn may never report that turn's cost. Claude Code on Paseo
reports none when Hub interrupts it, as for an unanswered permission request. For `daily_cost_usd`,
a run stopped on a permission request counts as an estimate: the trigger's `run_cost_usd`, or without
one, the costliest run of the last 24 hours which reported a cost. The trigger page shows it apart
from the reported cost, and it is not added to any other cost figure. With neither to go on, the
cost stays unknown and counts as nothing. A real figure needs a change in the Paseo daemon.

## One run's cost

The number compared with `run_cost_usd`, and with `daily_cost_usd`, is the agent's own estimate. It
can be too high for custom model names, so a limit can be reached before that much is billed.
[Price custom model names](#price-custom-model-names) corrects it for Claude Code.

`run_cost_usd` is checked before each step of a run. When the run has spent that much, it fails
before the next step, with `run_cost_limit`. A step in progress is never interrupted, so one long
step can spend past the limit.

An agent reports its cost when its turn ends, which can be shortly after its step is done. The next
step waits for that report, for up to two minutes. A cost which has not arrived by then counts as
nothing.

## What a run costs

An agent sends its whole context to the model on every turn: its instructions, the definition of
each tool it has, the host's instruction file and everything it has read so far. What it carries
before it starts is therefore paid again on each turn.

This is the first request of a gallery agent in characters, measured with Claude Code 2.1.358 on a
Paseo 0.22.4 daemon with a nearly empty user configuration. Four characters are roughly one token.

| Claude options                      | System prompt | Tools  | Whole request |
| ----------------------------------- | ------------- | ------ | ------------- |
| Lean, with the daemon's Paseo tools | 7,300         | 43,400 | 53,900        |
| Lean, with `mcp__paseo` disallowed  | 7,300         | 12,300 | 22,700        |

A model Claude Code does not know by name, and older Claude Code versions, get a longer system
prompt and longer tool descriptions. A large instruction file, plugins and hooks on the daemon host
add to every row, and on a well-used host they can be most of the request.

What moves the cost, largest first:

- **The model.** A step's `agent.model` sets it. Use a small model for short work such as triage,
  planning or a summary. A Claude template on a new trigger asks which model each step should use
  once a daemon and working directory are filled in.
- **Turns.** Each one sends the context again. Put what the agent needs in the prompt, such as
  `include_failed_logs` for a CI failure, so it does not spend turns fetching it.
- **What the agent starts with.** The options above. `setting-sources: user` still loads the
  daemon user's instruction file, hooks and settings; an empty value leaves those out, along with
  any model mapping or gateway set in that user's Claude settings, so the templates keep it.

The cost Hub shows is what the agent reports, not a bill. Claude Code works it out from its own
price list, and prices a model name it does not know, such as a gateway's alias, as a large model
unless [you give it a price](#price-custom-model-names). Cache writes are not listed among the token counts but are part of the cost. A daemon may also make
a short model call of its own to name a new workspace, which no run reports.

The gallery templates start with a cost cap. `run_cost_usd` stops a run before its next step. A
template whose run is a single agent has `daily_cost_usd` instead, since nothing stops a step part
way.

## Price custom model names

Claude Code takes your own prices from its
[`modelPricing`](https://code.claude.com/docs/en/settings-reference#modelpricing) setting. It is
read only from managed settings, so it goes on each daemon host, not in a trigger or in the daemon
user's settings. On Linux the file is `/etc/claude-code/managed-settings.json`, and an empty
`setting-sources` does not leave it out. It needs Claude Code 2.1.242, and `longPrompt` needs
2.1.334.

This example prices two aliases at the list prices of the models behind them, Sonnet 5.6 and Haiku
5.5, as of 2026-12-26. Check the
[pricing page](https://platform.claude.com/docs/en/about-claude/pricing), or use what your gateway
charges. Prices are US dollars per million tokens.

```json
{
  "modelPricing": {
    "overrides": {
      "fleet-sonnet": {
        "input": 2,
        "output": 10,
        "cacheRead": 0.1,
        "cacheWrite5m": 2.5,
        "cacheWrite1h": 4
      },
      "fleet-haiku": {
        "input": 0.1,
        "output": 0.5,
        "cacheRead": 0.01,
        "cacheWrite5m": 0.125,
        "cacheWrite1h": 0.2,
        "longPrompt": {
          "abovePromptTokens": 100000,
          "input": 0.5,
          "output": 2.5,
          "cacheRead": 0.05,
          "cacheWrite5m": 0.625,
          "cacheWrite1h": 1
        }
      }
    }
  }
}
```

Each key is the exact model ID Claude Code asks for, whether a step names it or a variable such as
`ANTHROPIC_DEFAULT_SONNET_MODEL` maps to it. The model name the gateway answers with does not
matter. A run which Hub lists as `default` needs a price for the ID that default resolves to on the
host.

The new figure appears on runs made afterwards, in the run page, Usage and both cost limits. Past
runs keep the old one. To check it, multiply a run's token counts by the prices. Cache writes are not
listed, so the figure can be somewhat higher than that sum.

## Failures in a row

When the newest `consecutive_failures` finished runs all failed or timed out, the trigger is paused.
Canceled and rejected runs neither break the streak nor add to it. While paused, matching events are
recorded as rejected runs. Pausing changes neither the trigger's configuration nor whether it is on.

To start it again, press **Resume** on the trigger page, save the trigger, or call
`POST /api/v1/triggers/{name}/resume` with a credential which has `configuration:install`. Runs which
finished before then no longer count.

## Alerts

Where [alerts](alerts.md) are set up, one is sent when a trigger is paused, and at most one a day
for a trigger whose daily limit is turning runs away.

## Rolling back

The database change is additive. A Hub from before limits (1.49.0 and earlier) cannot read a trigger
which uses `limits`, or a run which a limit rejected. Rolling back to one needs both removed first:

1. Save every trigger which has `limits` without them.
2. Rewrite the rejected runs as the one rejection such a Hub knows. They keep their place in history,
   with its wording about failures in a row instead of the limit which stopped them.

   ```sql
   update trigger_runs
   set rejection = jsonb_build_object(
     'code', 'consecutive_failures',
     'limit', ceil((rejection->>'limit')::numeric)::int)
   where rejection->>'code' in ('daily_cost_limit', 'daily_run_limit', 'trigger_paused');

   delete from alert_deliveries where kind in ('trigger_paused', 'trigger_limit_reached');
   ```
