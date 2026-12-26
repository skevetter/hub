# Testing a trigger

**Test**, on a trigger's page, runs the trigger on an event Hub already received, so you can see
what it would do before you turn it on. Owners and admins can test a trigger whether it is on or
off, and testing does not turn it on.

Pick one of the latest 20 stored events of the trigger's event types, found among the newest 1000
stored events. Each one says whether the
trigger's filters pass it, and names the first one that does not. The filters do not block a test.

The trigger's page also lists, under **Events that did not start it**, the latest five events its
filters turn away among its newest 100 events of those types. They are judged against the current
version, so an event older than your last edit may read differently from what happened then. GitHub
notifications are filtered as Hub collects them, so none are listed.

Each event is named by what happened (for example `Pull request opened` or `CI workflow on main`),
followed by where it happened and how its text starts.

**The agent runs for real, with the access this trigger gives it. Only Hub's own replies are held
back.** A held test records the final reply, progress messages, reactions, failure comments and
status updates, and the run page shows them under **Would have sent**. Anything the agent does
itself still happens, such as pushing a branch or opening a pull request. So do HTTP request steps, notify steps,
script steps, and the Slack and Discord tools the trigger grants. Select **Post replies and reactions
to the original conversation** to send them as a normal run would.

A test run is marked **Test**. It counts in Usage, and needs the same plan allowance, concurrency
room and daemon as any run. It counts toward the trigger's [limits](limits.md) on daily runs and
cost. It does not count toward the trigger's last run or its failures in a row, raises no alert, and
can run while the trigger is paused. It
cannot be run again from its run page; test the trigger again instead.

A schedule has no event to pick, so its test is a tick now. A manual trigger is tried with **Run
now**.

## No stored events

Hub lists only events it still holds. Cause one, for example by commenting on a pull request the
trigger watches, then open **Test** again. Events that reach a connection are stored even while the
trigger is off. Retention removes old content; see [run payload retention](run-payload-retention.md).

## API

See [testing a trigger](public-api.md#testing-a-trigger) in the public API guide.
