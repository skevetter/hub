# Concurrency limit

By default every matching event starts its run at once. `concurrency`, at the top level of a trigger
document beside `on`, limits how many runs of that trigger go at the same time.

```yaml
concurrency:
  limit: 1
  group: "${{ paseo.inputs.branch }}"
  when_full: queue
```

| Key         | Value                                                                                                 |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| `limit`     | Required. A whole number from 1 to 20.                                                                |
| `group`     | Optional. A template; runs with different results are counted apart. It may read `paseo` values only. |
| `when_full` | `queue` (default), `cancel_running`, `skip`.                                                          |

All events of one trigger share the limit. A group which renders blank, or longer than 200
characters, fails the run with `concurrency_group_invalid`.

In the trigger form, these are the "Concurrency" fields under the steps. A blank "Runs at once"
writes no `concurrency` key.

## Waiting

A run takes a slot before its first step and keeps it until the run ends. Until then it reads as
Queued (the public API reports `status: running` with `queued: true`), and waiting runs start in the order their events arrived. The
whole-run `max_runtime` starts when the run is created, so time spent waiting counts: a run which
reaches it while waiting times out. Set `max_runtime` long enough for the queue you expect.

A run which ends wakes the next in line. In case that is missed, Hub also looks at the next run
every 5 seconds and at those behind it every minute.

## Turning a trigger off or deleting it

Both cancel every run of the trigger which has not started a step, whether or not it has a limit, and
the run's page says why. Runs which have started carry on, including one waiting at a
[wait step](wait-step.md). The confirmation says how many runs will be canceled.

## Canceling the running run

With `when_full: cancel_running`, the newest run cancels what stands in its way, so that the newest
`limit` runs are the ones left. A run which shares an agent session with another unfinished run is
left to finish, and the newer one waits for it.

A limit applies to runs accepted after it was saved. Editing it does not change runs already
accepted.

## Skipping what arrives while full

With `when_full: skip`, an event which arrives while `limit` runs are unfinished starts nothing. Use
it for an event which repeats while nothing has changed, such as a monitor which flaps: the first one
gets an agent and the rest are only recorded.

Each is recorded as a run with status `rejected`, shown as **Skipped**, whose page links to the oldest
run which was in the way. It costs nothing, sends no alert, and does not count as a failure, toward
[limits](limits.md), or in the run counts on Home and in the daily summary. Run now and Run again are
skipped like any other event, and answer `Skipped: <trigger> is busy`. A test run is not skipped; it
waits its turn.

A skip is not an error. A [webhook](webhooks.md) delivery answers `202`, or `200` when it is a
redelivery, and `POST /api/v1/manual-runs` answers `200`, both with `"status": "skipped"`, the
`reason` and the `triggerRunId` of the record. `POST /api/v1/runs/{id}/rerun` adds `status` and
`reason` to the new `runId`.

## Per machine

A trigger's limit counts that trigger's runs. To cap what one machine does, set **Agents at once**
(1 to 50) on the Daemons page, from the daemon's actions menu. Owners and admins can set it. A daemon
without one has no limit, which is the default.

It counts the agents that workflow steps have running on that daemon. A step which continues the
conversation of a running agent adds none. Interactive sessions and script steps are not counted and
not held.

A step of a trigger which lists several daemons takes the first one with room. A step which has to run
on a full daemon (the only one listed, the one holding its conversation, or the one its run is already
on) waits, and the run's page says for which daemon. Waiting runs start oldest first. The run's
`max_runtime` keeps counting, and a run which reaches it while waiting times out with
"No room on <daemon> before the deadline". Lowering the limit stops nothing that is running.

A restarted Hub counts the same agents and keeps the same queue.

A step whose daemons are all offline waits the same way, and the run's page says which daemon and
since when. A run which reaches its limit with them still offline times out with
"daemon <name> was offline until the deadline". A step which had already started keeps the ordinary
timeout.

To stop a trigger which overspends or keeps failing, see [limits](limits.md).
