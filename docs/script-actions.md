# Script actions

A trigger runs one action when its event arrives: an agent prompt, or a shell script on the daemon's
host. Choose **Script** under **Action** in the trigger form. Hub opens a terminal on the daemon,
runs the script there, and records the exit code and the end of the output in the run history.

Hub does not check that the script works on the host. You own that. Hub reports what happened.

To start a script from the app, see [Run it from the app](#run-it-from-the-app). To start one from your own
service with a bound API key, see [authenticated webhook triggers](webhooks.md).

## Where to see a script's result

Open **Activity** and select the run to see its status, exit code, and output. Hub stores the
output and shows it to organization members. Scripts should not print secrets.

## YAML

Put `script` under `run` in place of `agent` and `prompt`. This trigger runs a build whenever
GitHub asks for a review on `acme/webapp`:

```yaml
name: build-on-review
enabled: true
on:
  github.notification:
    filters:
      repo: acme/webapp
      reason: review_requested
run:
  target:
    daemon: your-daemon
    cwd: /workspace/webapp
  script: |
    set -e
    npm ci
    npm test
    echo "$HUB_EVENT_JSON" | jq -r '.github_notification.html_url'
  max_runtime: 15m
```

A script trigger accepts only these fields under `run`:

| Field         | Meaning                                                                            |
| ------------- | ---------------------------------------------------------------------------------- |
| `target`      | `daemon` and `cwd`. The directory must be a project open in Paseo on that host.    |
| `script`      | The script text, run by `/bin/sh -c`. Multi-line is fine.                          |
| `max_runtime` | How long the script may run. Defaults to `10m`. Hub stops the script at this time. |
| `github`      | Optional. A short-lived token for the script. See [GitHub token](#github-token).   |

Every other run option is refused when you save, with the reason: `agent`, `prompt`,
`continuation`, `output`, `outputs`, `env`, `idle_timeout`, `startup_timeout`, `title`,
`background`, `auto_archive`, and `worktree` under `target`. A `run` is a script or an agent,
not both. Use `steps` for both, and for a script that needs
[its own worktree](multi-step-triggers.md#a-worktree-for-each-run).

The script text is literal. Hub never renders `${{ }}` into it, and a script that contains one is
refused. Read the event from `HUB_EVENT_JSON` instead.

## GitHub token

A script gets a GitHub token only if it asks for one. `github` takes the same fields as on an agent
step, with the same checks. See [GitHub authority](workflow-authority.md#github-authority).

```yaml
steps:
  - id: push
    github:
      connection: your-github
      repositories: [acme/webapp]
      permissions:
        contents: write
    script: |
      git -c credential.helper= \
        -c credential.helper='!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f' \
        push https://github.com/acme/webapp.git HEAD:refs/heads/hub/example
```

The script reads the token from `GH_TOKEN`. Hub sets no Git configuration, so pass the credential
helper yourself, and push from a repository whose hooks and settings you trust.

- Hub mints the token when the step starts and revokes it when the step ends, fails, times out or is
  stopped. Each new attempt and each repeat pass gets its own. GitHub
  itself ends a token after one hour, so a longer script has to push or call GitHub within that hour.
- A terminal's arguments are visible in the host's process list, so Hub never puts the token there.
  It types the token into the terminal once the shell has turned echo off.
- Hub replaces the token with `[token]` in the output before storing it. That catches the token as
  it is, not an encoded or split copy, so do not print it.
- If no token can be minted, the step fails with the reason and nothing runs. If the token does not
  reach the shell within 30 seconds, the step fails with `The GitHub token did not reach the
  script.`
- Other processes of the daemon's user can read the script's environment while it runs.

## A script and an agent on one event

To run a script and an agent in order, with `if` between them, use `steps`. See
[multi-step triggers](multi-step-triggers.md).

To run them independently for the same event, write two triggers. Hub already starts every trigger
an event matches, so both run, each on its own. Triggers do not wait for each other or share
output.

The script trigger:

```yaml
name: build-on-review
on:
  github.notification:
    filters:
      repo: acme/webapp
      reason: review_requested
run:
  target:
    daemon: your-daemon
    cwd: /workspace/webapp
  script: npm ci && npm test
```

The agent trigger on the same event:

```yaml
name: review-on-review
on:
  github.notification:
    filters:
      repo: acme/webapp
      reason: review_requested
run:
  target:
    daemon: your-daemon
    cwd: /workspace/webapp
  agent:
    provider: codex
    mode: full-access
  prompt: |
    Review the pull request in this notification.
    Notification: ${{ paseo.context }}
```

Save each as its own trigger.

## Event data

The script gets the event as JSON in the `HUB_EVENT_JSON` environment variable. It is the same
JSON an agent prompt receives for `${{ paseo.context }}`: the notification, the GitHub, Slack,
Discord or Linear event, the schedule tick, or a manual or webhook event.

Hub passes the event and the script as separate arguments to the terminal's process, never inside a
shell string, so event text cannot change what the shell runs. Both arguments are visible in the
host's process list while the script runs. Do not put secrets in the script text or expect the
event to stay private from other users on that host.

Treat `HUB_EVENT_JSON` as untrusted text. Read it with a JSON tool such as `jq`. Never pass it to
`eval`, `sh -c`, or an unquoted command substitution, because a title or a comment in the event can
contain shell syntax.

Event data over 100,000 bytes fails the run with a clear message, because the host limits the size
of one argument. Attachment links in the event are scoped to an agent execution. A script has none,
so those links do not resolve.

## Permissions on the daemon

Hub runs a script through the daemon's terminal requests. A daemon must grant Hub these
permissions, besides `hub.execute`, which every Hub target needs:

| Permission        | Needed for                                          |
| ----------------- | --------------------------------------------------- |
| `workspace.write` | Create the terminal and stop it.                    |
| `workspace.read`  | Read its output and check that it is still running. |

Hub needs `workspace.manage` only for
[a worktree for each run](multi-step-triggers.md#a-worktree-for-each-run). Grant the two
permissions on the host that runs the daemon:

```sh
paseo hub permissions grant workspace.write
paseo hub permissions grant workspace.read
```

The terminal opens in a project that Paseo already has open. If `cwd` is not one, the run fails
until you open the directory as a project on that host.

## How a run works

Hub starts `/bin/sh` in a terminal 240 columns wide and 50 rows tall. The shell runs your script as
`/bin/sh -c`, prints a marker line with the exit code, then waits up to ten minutes so the output can
still be read, however slowly the daemon answers. Hub polls the terminal about every 250 ms, and about every second after the first 10
seconds. When it sees the marker it takes the exit code, keeps the output before it, and asks the
daemon to stop the terminal. Hub asks the same when the script times out, the terminal vanishes, or
the run fails.

What Hub guarantees about that stop, and what is best effort:

- **Retries.** Hub repeats a failed stop request with backoff, five attempts, and treats an answer
  of "nothing stopped" as done only when the daemon also no longer lists the terminal.
- **Unconfirmed stops are recorded.** If the daemon never confirms, the step output carries a
  `cleanup` record with the daemon, directory, terminal name and id. The run still ends normally.
- **A sweep finishes the job.** Hub retries every `cleanup` record when the daemon connects, when
  Hub starts, and about once a minute while the daemon is connected. It also stops any terminal
  named `hub-script-` in the workspaces or directories those records name, unless a running step owns it. When the
  daemon confirms, the record is removed.
- **Best effort.** The sweep looks only where a record points: the workspace the daemon chose for the terminal when Hub saw it, else the directory. A terminal Hub never
  heard of, in another directory, is not found. A daemon that stays offline keeps its terminals
  until it reconnects. The terminal ends on its own within ten minutes of the script finishing.
- **Capture.** A failed or lost capture is asked again until the deadline. It does not fail the run.

- **Agent workspaces.** Archiving a workspace ends the terminals in it, and a terminal lands in
  whatever workspace is open on its directory. So a script waits while an agent's workspace on its
  directory, or above it, is being archived, whichever run the agent belongs to, and Hub holds that
  archive back while any script runs there. A script waits at most a minute for an archive the
  daemon does not confirm.
- **Output.** A terminal merges stdout and stderr into one stream. Hub keeps at most the last 64 KB
  of it, with terminal escape codes removed, and marks the output truncated when it cut anything.
  Hub reads the last 400 terminal rows, and rows wrap at 240 columns.
- **Environment.** The script inherits the daemon's environment. Hub cannot change it. Start the
  script with `env -i` or unset what you must hide.
- **Input.** Nobody types into the terminal, apart from Hub handing over a
  [GitHub token](#github-token) before the script starts. A script that reads from stdin waits until
  it times out.
- **Shell.** The script runs under `/bin/sh`, not your login shell. Write POSIX shell, or start the
  script with a different interpreter.
- **Time limit.** The daemon has no timeout. Hub stops the terminal at `max_runtime`, or earlier if
  the whole trigger deadline comes first, and marks the run timed out. The message says which
  deadline ended it, for example `script timed out after 1m, when the trigger's deadline came
  first (the step allows 10m)`.
- **Script size.** The script text is at most 64 KiB and has no NUL bytes. Hub refuses to save
  anything else.
- **Visibility.** While it runs, the terminal is named `hub-script-` followed by the id of the step
  run, a UUID Hub assigns, not the step's name. Anyone who can see the project in Paseo on that
  host can read it.
- **Exit code.** Exit code 0 succeeds. Any other code fails the run with `script exited <code>`.

The run detail shows the step's exit code and a collapsible **Output**. The step output is
`{ exit_code, output_tail, truncated }`. `exit_code` is `null` when the script never reported one.
When the trigger [lists several daemons](multi-step-triggers.md#running-on-one-of-several-daemons),
it also has `daemon_id`, the one the script ran on.
Hub removes terminal escape codes and every control character except tab and newline from the
output before storing it, so a script that prints NUL bytes is still recorded with its exit code.

With `PASEO_HUB_RUN_TIMELINE=true`, the stored run timeline also records script start, duration and exit code. It does not copy script output. See [run timeline capture](public-api.md#run-timeline-capture).

**The output is stored and shown.** Hub keeps the output tail in its database and shows it in the
run history to everyone who can read the project's runs. That includes anything the script prints:
secrets from the daemon's environment, `set -x` traces, tokens in error messages. Do not print
what you would not put in a run log.

## Limits

Hub runs only so many scripts at once. A script over a limit waits and starts when a slot frees. It
does not fail.

| Setting                            | Default | Meaning                                               |
| ---------------------------------- | ------- | ----------------------------------------------------- |
| `PASEO_HUB_SCRIPT_MAX_PER_DAEMON`  | `5`     | Scripts running at once on one daemon.                |
| `PASEO_HUB_SCRIPT_MAX_PER_TRIGGER` | `3`     | Scripts running at once for one trigger in a project. |

Each is a whole number from 1 to 50. Hub refuses to start with anything else. A script waiting for
a slot is checked again every couple of seconds, and its run deadline keeps counting.

Scripts run only on a Hub process that holds the daemon's connection, and a running script is
watched by that process alone. Running two Hub processes on one database is not supported for
scripts.

Pending cleanup records for a daemon that never returns stay in the step output until it reconnects.

## Restart and recovery

Hub records the terminal as soon as it exists. If Hub restarts while a script runs, the new process
stops the recorded terminal and fails the run with `script interrupted: Hub restarted while it was
running`. It does not run the script again, because the script may not be safe to repeat. If the
daemon is offline at that moment, Hub waits for it to reconnect, and the step deadline still ends
the run if it does not.

If Hub never learned the terminal's id because it stopped in that short window, it finds the
terminal by its name and stops it.

If Hub was down past the step's deadline, the database marks the step and the run timed out when Hub
returns. Hub then stops the terminal as well. If the daemon is not connected yet, the step keeps a
`cleanup` record and the sweep stops the terminal when the daemon connects.

Hub keeps a record of each script's token until GitHub confirms it is revoked, so one left by a
restart is revoked afterwards.

## Security

A script is arbitrary code that runs as the daemon's user on the host. Treat who can start it as a
permission to run code there. Hub refuses to save a script trigger that is not safe by these rules:

- **Slack, Discord, GitHub and Linear events.** `filters.from_users` must name the people allowed
  to start it. A `*` or an empty list is refused. The form hides the Everyone choice for a script.
  These names come from the provider's own event, which the provider signs.
- **GitHub notifications.** A notification has no author to allowlist, so a script on it must set
  both `filters.repo` and `filters.reason`. `reason` must be one of `author`, `assign`,
  `review_requested`, `state_change` or `ci_activity`. Hub refuses `mention`, `team_mention`,
  `comment`, `subscribed`, `manual` and any other reason, because anyone can mention a user.
  The allowed reasons are not outsider-proof. On a public repository an outsider can cause
  `author` (any comment on a thread you created), `state_change`, and possibly `ci_activity`.
  The script text stays fixed, so an outsider controls only when the script runs and what is in
  `HUB_EVENT_JSON`. Treat the event data as untrusted, and use script triggers on private
  repositories.
- **Schedules.** A `schedule.tick` script needs no audience. Only Hub starts it.
- **Manual runs and webhooks.** A `manual.run` script must name its allowed actors in
  `filters.from_users`; a wildcard or empty audience is refused. A signed-in owner or admin whom it
  names can [run it from the app](#run-it-from-the-app). Both the hooks and manual-runs
  endpoints require an API key with a bound actor for script actions. Hooks returns
  `403 key_actor_required` without a bound actor and `404 trigger_not_found` for an actor the trigger does not allow. Manual-runs returns
  `403 key_actor_required` without a bound actor and `403 actor_forbidden` for a different body actor.
  Event data reaches the script only through `HUB_EVENT_JSON`, never through command templates.

## Run it from the app

**Run now** on the trigger page starts a `manual.run` script trigger when all of these hold:

- You are an owner or admin of the organization.
- Your email is verified. A Hub without [email delivery](../README.md) sends no
  verification mail, so **Run now** stays unavailable to an account which is not already verified.
- `filters.from_users` names your email address exactly, in lowercase. A wildcard does not count.

Hub asks you to confirm before it starts, because the script runs on the daemon host. **Run again**
on a past manual run of a script trigger follows the same rule, or uses an API key bound to an actor
the trigger names. Members and CLI credentials cannot start or repeat one.

The same event can still start an agent trigger for everyone. The checks apply to the script
trigger alone.

A script gets no Hub connection secrets, and a GitHub token only through `github`. Otherwise it
sees the daemon's environment and the event, nothing else from Hub. Anyone who can save triggers in an organization can run code on
every daemon that grants Hub the permissions above, so give that role carefully.

## Troubleshooting

| Message                                                                                                                                                        | What to do                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| The daemon does not allow Hub to run scripts: run `paseo hub permissions grant workspace.write` and `paseo hub permissions grant workspace.read` on that host. | Run both commands on the host, then retry.                                                                                                       |
| Open `<cwd>` as a project in Paseo on that host, then retry.                                                                                                   | Open the working directory as a project in Paseo, or point `cwd` at a project that is open.                                                      |
| terminal ended before reporting an exit code                                                                                                                   | Something closed the terminal, or the host restarted. The output shows what it printed.                                                          |
| script exited `<code>`                                                                                                                                         | The script failed. Read the output.                                                                                                              |
| script timed out after `<time>`                                                                                                                                | Raise `max_runtime`, or make the script faster. Hub stopped the terminal.                                                                        |
| script interrupted: Hub restarted while it was running                                                                                                         | Hub restarted during the run. Start it again if it is safe to repeat.                                                                            |
| The daemon is not connected to this Hub, so it cannot run the script.                                                                                          | Connect the daemon. A script runs only on a daemon connected to this Hub process.                                                                |
| trigger `<name>` runs a script, so `<event>` needs filters.from_users...                                                                                       | Name the people allowed to start it.                                                                                                             |
| trigger `<name>` runs a script on github.notification...                                                                                                       | Set both `filters.repo` and `filters.reason`, and use a reason that is not a mention.                                                            |
| key_actor_required on a manual script run                                                                                                                      | Use an API key with a bound actor named in filters.from_users, not a CLI credential. In the app, sign in as an owner or admin it names by email. |
| script text is not templated...                                                                                                                                | Remove the `${{ }}` and read `HUB_EVENT_JSON` in the script.                                                                                     |

## Ownership

`src/config/compiler.ts` owns the script step and its launch checks. `src/triggers/configuration/`
owns the `run.script` document shape and the form. `src/daemons/terminals/` owns the terminal
requests and the wrapper. `src/workflows/script-step.ts` runs a step for the durable engine. The
step's terminal and result live in the existing step output, so there is no extra table.
