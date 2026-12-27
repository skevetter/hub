# Changelog

## Unreleased

### Added

- Request steps can limit a GitHub connection's token to named repositories and permissions. Templates that open draft pull requests ask for Contents read and Pull requests write on the selected repository.
- Trigger templates that push code offer a fresh worktree for each run. It is the default when the selected daemon has granted `workspace.manage`.
- A run waiting because its daemon is offline now says which daemon and since when. When the deadline ends it, the run, its alert and its failed-run comment say the daemon was offline, not that the time limit was too short.
- The trigger form edits a trigger with several events from one service and connection. Add or remove an event there, and give each its own filters and, when they differ, its own audience.
- **Run now** starts a trigger which runs a script, for a verified owner or admin the trigger names by email, after a confirmation.
- The trigger form edits request and notify steps, so more triggers and templates no longer need YAML. A template opens in the form whenever the form can show it, and a step added from a service stays there.

### Changed

- Pull requests from templates take a title that says what changed, from the commit. Fill the template again to get this.
- The trigger page offers **Run now** only for a trigger with a manual event, and each recent run is named by what started it and when.
- A rejected run shows no duration instead of "0s".
- Triggers and session profiles read **On** or **Off** everywhere, as the Turn on and Turn off buttons do.
- A step with a `max_runtime` under 10 minutes and no `idle_timeout` now saves: its idle limit is the time limit. It was refused because the 10 minute default is longer.
- **API:** `POST /api/v1/manual-runs` now answers `400 invalid_input` when the trigger's input filters turn the input away. It answered `409 dispatch_conflict` and asked for a retry, which could never work.
- A run started with an API key or CLI login reads "Started with API" instead of "Run now".
- Save errors name the field they are about, and no longer start with a stray colon.
- The trigger editor is shorter and follows the rest of Hub: ruled, numbered sections in place of boxed cards, optional event filters under **Narrow which events**, one step's time limits under **Time limits**, and templates under **Start from a template**.
- A failed run says why right under its status, and a failed script shows its last line next to the exit code.
- The Alerts page shows the daily summary fields only once alerts are on, and the Settings tabs fit one line on a phone.
- A new trigger shows four templates, with the rest one click away. The step options about finishing and visibility are folded under **When the agent finishes**.

### Fixed

- Trigger templates that push from a script now publish commits signed by GitHub. Fill the template again to get this.
- A worktree template no longer fails every run when the worktree's setup changes a tracked file. It refuses to install in your main clone.
- The pull request review template reviews drafts when they open, and again when marked ready only if the commits changed. Fill the template again to get this.
- An agent from a template with a fresh worktree for each run can no longer move or delete the clone's own branches, or rewrite its index or `HEAD`. A trigger saved earlier keeps its old settings: fill the template again to get the new ones.
- A run that timed out no longer says the model never answered when the agent was thinking, or when Hub could not hear it because its daemon was offline or Hub had restarted.
- Telegram webhook alerts and summaries keep `<`, `>` and `&` as written unless the address requests HTML parsing.
- Run pages, failure alerts and failed-run comments explain when the model could not be called or never answered.
- Agent reports that quote an API error on a later line remain visible, while raw daemon error text stays hidden.
- Saving a change to a trigger, or turning it on or off, keeps the spacing of lists and maps you did not change. It rewrote `[a]` as `[ a ]` throughout the document.
- **Run again** on a script run is off, with the reason and the way to fix it, when the trigger does not let you start it, and a run with no agent step no longer speaks of its agents.
- **Run again** on a manual run of a script trigger now asks the same of whoever repeats it as starting it does.
- A trigger's history shows each version's date and time, names the keys each change sits under, and says when a version brings an earlier one back.
- A skipped step reads as skipped in a run's technical details and to members, not as a failed run.
- More failed runs read plainly: a script which stopped to wait says why and lists what it waits on, a refused push, an HTTP error status, a closed terminal and unreadable CI checks say what is known and what to check, and limits read "45m" rather than "45m 0s".
- A failed run says what happened and what to do: which time or cost limit it reached and its value, how to allow a tool the agent was not permitted to use, who rejected an approval, and what an interrupted agent means. The stored reason stays underneath in small type, and the API is unchanged.
- A failed script's reason is the line that says why, such as git's `error:`, rather than the hint printed after it.
- A refused continuation names the settings which differ.
- A trigger's summary line separates its filters with commas and says what its runs do in a sentence of its own.
- A trigger's page lists how many runs go at once, and what happens when it is full.
- **Limit to the checkout** says what it would change, and asks before it replaces provider options you wrote.
- A webhook run with no message no longer shows an empty **Message** row.

- An embedded-mode Hub starts again after a crash, an OOM kill or a restore from backup, instead of refusing its own leftover lock. A second Hub on the same data directory is still refused. Stop the old Hub before starting the new one on the same directory.
- Enrolling a daemon id that is already enrolled answers 409 and keeps the enrollment token.
- A new trigger's YAML view opens before the form is filled in, with the missing values left blank.
- Hub's MCP endpoints speak protocol 2026-07-28, so Claude Code and other current clients connect without a rejected first handshake. Older clients are still served.
- Saving a trigger checks its model against the daemon's catalog for the trigger's working directory, so a model configured only for that project is no longer rejected.

### Added

- A run's page links each agent step to its agent with **Open in Paseo**.
- A trigger's page sets its runs from the last 24 hours as figures, and each recent run says how long it took.
- An agent step in the trigger editor can run in the background, or keep its agent after the run instead of archiving it.
- A trigger can give its agent Slack and Discord tools for chosen channels with `run.tools`, whatever event starts it. Hub calls the provider itself, so the agent never sees the token. Set it on an agent step in the trigger editor or in the YAML view.
- Every titled section, on every page, opens with a heavy rule and a bold heading, with more space between sections.
- The trigger list shows enabled triggers first, and each row says how its latest run went and when, on phones too.
- `PASEO_HUB_ORIGIN_SECRET` makes Hub refuse requests that did not come through your proxy, and malformed server function requests now get a plain 400 or 413.
- The Activity list shows how long each run took, counting up while it runs, in place of the Provider column.
- The Connections page counts connections and the ones that need attention, and lists each provider as a ruled row led by its state instead of a boxed card.
- Replies an agent sends to Slack, Discord, GitHub or Linear end with an "Open in Paseo" link to its session. It opens a signed-in page in Hub that hands off to the Paseo app. Needs an HTTPS public URL.
- The Daemons page starts with how many machines are connected and how many need a check, and lists each daemon as a ruled row led by its state instead of a boxed card.
- A Slack-triggered agent's context says where the mention was posted and lists the files sent with it, under `slack.trigger_message`.
- Slack shows the eyes reaction as soon as a run is accepted.
- A run page leads with how long the run has taken over its state, and shows its facts beside the prompt and result on a wide screen.
- Home lists the latest runs with their state, trigger, source and agent, links each one to its page, and refreshes every 10 seconds.
- Connections shows a connection that needs authorization in the attention colour, and a run with its timeline off no longer shows an empty timeline table under the notice.

- The Daemons page shows how an offline daemon last disconnected, using the close code and a short reason Hub itself sent, or "no heartbeat" after a missed heartbeat. Hub logs one warning when a daemon stays offline for more than 10 minutes. The warning timer is lost when Hub restarts, so a daemon already offline at startup is not warned about until it drops again.

- `GET /health/slack` reports the aggregate Slack Socket Mode delivery state and any reason code without exposing app or connection details.

- Hub buffers verified GitHub App webhooks when PostgreSQL is starting, out of connections, or otherwise unavailable. It replays them only for the same App and counts other intake failures at most once per minute before quarantine. See [GitHub App webhook buffering](docs/webhooks.md#github-app-webhook-buffering).

- Optional interactive session runtime lets Hub start and steer agents on enrolled Paseo daemons, queue messages, and reconnect to the existing agent after a restart. It is off by default. See [interactive sessions](docs/interactive-sessions.md) for settings and message retention.

- Optional run timeline capture records redacted lifecycle and tool events, persisted step outcomes, and sealed run summaries. Durable queues, byte budgets, reconciliation and expiry tombstones preserve terminal state. Capture is off by default. Source progress messages are not yet provided. API keys can include the separate `runs:read` scope.
- Optional run event streams support scoped API keys, CLI credentials and member sessions, cursor replay, live polling recovery, bounded queues, reauthorization and graceful shutdown.
- Activity links open tenant-scoped run details with live tool timelines, permission waits, script results, polling fallback, and timeline expiry and provenance.
- Authenticated webhook triggers accept messages and typed input data at `POST /api/v1/hooks/{trigger}` with scoped, actor-bound API keys, optional allowed trigger names, durable idempotency, size and rate limits, and named-audience script support. See [authenticated webhook triggers](docs/webhooks.md) for setup, examples, retention and rollback safety.
- `run.complete_on_turn_end: true` completes an agent run as succeeded when the agent ends its turn without calling `finish_execution`, instead of failing it at `idle_timeout`. It is off by default. The result records `completion: inferred_from_turn_end` and the agent's closing message. See `docs/unattended-prompts.md`.
- `github.pull_request_synchronized` triggers a workflow when new commits are pushed to a pull request, with the pushed head SHA in the agent context.
- The GitHub `exclude_contains` filter skips an event whose text contains the given string, so a general mention trigger can leave a command such as `@bot review` to the trigger that owns it.
- `github.pull_request_ready_for_review` triggers a workflow when a draft pull request is marked ready for review, without running on creation or later pushes. GitHub pull request deliveries expose the draft status and head SHA in the agent context for revision checks.

### Changed

- API keys that an admin minted stop working when that admin is demoted to member or removed from the organization. A migration also revokes every live key whose creator is no longer an owner or admin of its organization. The keys list marks them "Revoked: its creator lost manager access". A current admin must mint them again, and a GitHub signing key needs a new secret in GitHub. Keys with no recorded creator are not touched.
- Organization members who cannot manage triggers now see a summary of each trigger instead of its configuration. The trigger page and list no longer send them the YAML, allowed callers, environment values, prompts, script text, step conditions or conversion blockers, and the editor refuses them. Owners and admins see the same as before, plus the conversion blockers of a migrated trigger on its page. For a member, a script step's run detail shows its exit code but not what it printed, and failure and cancel text in run detail, timeline pages and the live stream is replaced by a fixed sentence. An agent step's output and the event a run started from stay visible, and an agent's output can still repeat what it was given.
- Runs whose daemon stays offline now fail with `daemon_disconnected` after 15 minutes by default. Set `PASEO_HUB_DAEMON_DISCONNECT_GRACE_MINUTES` to 1 to 60 minutes, or to `0` to turn this off. The expiry assumes one Hub machine holds the daemon connections. With several Hub machines on one database, set it to `0`.
- Team and API key settings act on the organization in the page address, not the organization last selected in the session. The session-authenticated endpoints `POST /api/auth/paseo/api-keys`, `POST /api/auth/paseo/rotate-api-key-signing-secret` and `POST /api/auth/paseo/retire-api-key-signing-secret` now require `organizationSlug` in the JSON body, and `GET /api/auth/paseo/api-keys` requires it as a query parameter. A request without it fails with `400 invalid_request`. A slug that does not exist or that the caller does not belong to fails with `404 organization_unavailable`. Hub no longer falls back to the active organization. See [authenticated webhook triggers](docs/webhooks.md).
- Linear connections request assignable and mentionable agent scopes and show consent for each installation. Existing connections require reauthorization. The assigned issue trigger also accepts delegation to the installed app. See [Linear agents](docs/linear-agents.md).
- Unhandled provider event receipts expire automatically after seven days on every instance. Receipts routed to a trigger or still referenced by a run or attachment remain available.
- The Docker image runs Hub as the unprivileged user with UID 1000 instead of root, and the application directory is read-only to it. In embedded database mode the default data directory moves from `/root/.local/share/paseo-hub` to `/home/node/.local/share/paseo-hub`. Before upgrading, back up any volume mounted at the old path, mount it at the new path or set `PASEO_HUB_DATA_DIR` to an absolute path, and make the directory and its files owned by UID 1000. Hub with PostgreSQL through `DATABASE_URL` is unaffected.

### Fixed

- Run now on a trigger page matches what manual dispatch accepts. A trigger renamed when projects were merged runs under its original compiled name. The button is off, with a reason, when the signed-in account is not allowed, the trigger needs an input that has no default, the trigger's input filters reject a run with no input, the trigger runs a script, or Hub could not check. Legacy conversion blockers no longer disable Run now. The eligibility result carries only a reason code, never the allowed users.
- When a daemon reconnects, a pending run whose first daemon replies were lost is repeated before the prompt is sent, like a fresh dispatch. A run that timed out no longer starts another attempt while it waits to repeat.
- Hub closes a daemon connection that answers pings but does not send its server info within 30 seconds, so the daemon goes offline and Hub logs the close as "handshake timeout". If the daemon does not return, the 10 minute offline warning follows.
- GitHub reactions settle without retrying when the target is gone and GitHub returns 410.

- A Slack event that hangs in Hub's intake or in a trigger handler no longer blocks later Slack events on the same connection. Hub still acknowledges an event only after it is accepted and handed to the trigger handlers. It stops waiting after 30 seconds, leaves that event unacknowledged so Slack redelivers it, and logs a warning with the event type and receipt id. A reconnect no longer queues behind the old connection, and a frame left over from a replaced connection can no longer change the new one. While 32 events still have handler work in flight, even if one of their handlers already failed, Hub leaves new events unacknowledged instead of starting more, and it starts no handler once it is stopping.

- Plain GitHub Octokit calls follow same-origin redirects for reads and replayable requests that keep their method, and refuse cross-origin redirects. A 301, 302 or 303 answer to a write is refused even when it has no Location, and only string and binary bodies are replayed on 307 and 308. GitHub progress comment requests still refuse all redirects.

- A delayed disconnect from an older daemon socket no longer marks the daemon offline after it reconnects.

- Requests to `/.well-known/*` that ask for JSON now get a JSON 404 instead of a 406 from the page router, so OAuth discovery probes see "not supported" rather than a server error.

- Database migrations run on their own connection with no statement timeout, so a migration statement that takes longer than three seconds is no longer cancelled at startup. Machines that start together migrate one at a time. A machine stops waiting for another machine's migration after five minutes, set with `PASEO_HUB_DATABASE_MIGRATION_LOCK_WAIT_MS`. See [database pool](docs/database-pool.md).

- The workflow worker does less database work when idle. Runs waiting for an offline daemon resume when it reconnects and still time out at their deadlines.

- An idle Hub reads the database about half as often. The worker checks for overdue deadlines and lost wakeups every 5 seconds instead of every tick, looks for unsent completion notifications every second, and the schedule clock skips the database until a schedule is due. A deadline or a lost wakeup is noticed up to 5 seconds later.

- Failed Slack, Discord, and GitHub completion notifications wait for the provider's `Retry-After` or a longer backoff with jitter. Hub stops after eight attempts, or immediately if the provider rejects the request permanently.

- Run timelines retain stored history and order configuration evidence by request issuance across delayed reads.
- Completed capture-off run pages stop event polling after final results load when no timeline remains.
- Run details refresh completed step results when timeline capture is off.
- Running durations use human units and update while the tab is visible.
- Long trigger names remain contained in run detail headers.
- Unavailable runs retain a tenant-scoped return link to Activity.
- Stream reauthorization tests wait for pending pooled queries before advancing the clock.
- Fetch-forbidden HTTP methods return a transport method problem before request construction.
- Stream storage failure reports retain the request identifier returned in the response.
- Registered responses returned after client disconnect run abort cleanup once and cancel their bodies.
- Response lifecycle ownership survives the compiled server boundary, including stalled stream deadlines.
- Run stream HEAD and unsupported methods reject without opening subscribers or falling through to page rendering.
- Stream closure logs retain safe authentication kind and subject identifiers without changing credential redaction.
- Disabled run streaming preserves the existing shutdown admission and resource order.
- URL userinfo detection covers special-scheme slash and backslash forms before logger rewriting, with differential URL-parser coverage.
- Armored-block detection avoids quadratic retries within long dash runs at the accepted input limit.
- Truncation notices wake subscribers after a committed accounting acknowledgement is lost and later recovered.
- URL userinfo containing whitespace is redacted as a whole field, including non-HTTP schemes and encoded separators.
- Retained drop-accounting batches use durable identities so lost acknowledgements do not increment their counters twice.
- Projected free text with credential hints, userinfo, armored blocks or unresolved encodings is replaced as a whole field.
- Failed accounting recovers after sealing without run activity, reclaims idle queues and exposes bounded-retry abandonment counters.
- Stored timeline redaction handles escaped quoted credentials and quoted Authorization values.
- Startup credential protection includes raw and effective Resend API keys and bootstrap owner passwords with reader coverage checks.
- Timeline drain and terminal reconciliation waits are bounded during shutdown.
- Terminal reconciliation errors use startup credential protection when reporting failures.
- Excess terminal steps refresh live omission counts and create one truncation notice.
- Failed drop-accounting batches retry on later queue wakes without blocking completion.
- Status-writer coverage checks both PostgreSQL and memory persistence.
- Background sweep tests restore real worker timers and fail fast if a fake timer leaks into another file.
- Progress message admission waits for concurrent retention before checking timeline expiry, so a tombstoned run cannot regain a progress row.
- Timeline notifications coalesce stalled asynchronous subscribers into one pending wake and discard it on unsubscribe.

## 0.11.0 - 2026-10-25

### Added

- One trigger can run on a schedule and on demand: `schedule.tick` may share a document with other events such as `manual.run`, so a prompt no longer needs two files. A tick runs with each input's default, so a document with a schedule cannot declare a required input.
- `run.background: true` creates a Paseo background workspace for a run, keeping automated runs out of ordinary workspace listings. It defaults to `false`; daemons without background workspace support ignore it and run visibly.
- An unverified user who signs in with the correct password receives a verification email immediately, and the link signs them in.

### Changed

- CLI logins authorize only while their creator is still an owner or admin of the organization; removing or demoting a member revokes their CLI credentials. Organization API keys and enrolled daemons are unaffected.
- Connecting a GitHub installation now requires the GitHub account owner, or an active admin of the organization that owns the installation. The GitHub App needs the Members read-only organization permission; an existing App must have it approved on the installation before reconnecting.
- Connecting a GitHub App discovers its complete repository catalog before reporting success, and installation webhooks keep the catalog current, so a trigger with `filters.repo` resolves repositories on a newly connected installation.
- Tables size each column by its widest value; only columns whose values can be cut share the remaining width.

### Fixed

- Every run of a trigger with several events carries the trigger's name, instead of an internal event name, in workspace titles and on the home page.
- Background runs receive agent status updates, so Hub observes completion, enforces the idle timeout, and archives the workspace instead of leaving cleanup pending.
- A run with `auto_archive: true` whose agent went idle during a Hub restart, reconnect, or deploy is archived after recovery instead of staying open indefinitely.
- GitHub notifications for a deleted comment or an uninstalled App settle instead of retrying every 30 seconds.
- When a background refresh of a loaded Hub screen fails, the screen keeps its last loaded content and retries instead of replacing it with an error.

## 0.10.0 - 2026-09-29

### Added

- Scheduled triggers that run on a calendar recurrence, with time zones.
- Conversation continuity: a new arrival in the same issue, pull request, or thread continues the agent already working there instead of starting another, with explicit keys and an opt-out.
- A new arrival for a running agent steers it, including agents that run with scoped execution credentials.
- A Home page for new organizations with a setup checklist, a notice when provider events arrive with no trigger listening, and a seven-day overview.
- Saving a trigger validates its agent against the target daemon, so a model, mode, or provider the daemon cannot run is refused at save instead of failing the first run.
- A `startup_timeout` setting for machines that need longer than the default two minutes to start an agent.

### Changed

- Upgrade Paseo daemons before upgrading Hub: conversation continuity needs the current daemon.
- One consistent interface across sign-in, organization administration, projects, connections, triggers, and instance settings.
- The trigger editor walks four numbered steps: what arrives, who may send it, where it lands, and what runs there.
- Trigger forms list only the events Hub handles, and label events require the label they match.
- Alerts say what happened, and empty pages no longer draw empty tables and panels.
- Paseo shows Hub executions under their trigger's name instead of an execution id.

### Fixed

- Active agents keep their execution credentials across Hub restarts and reconnect to the same daemon agent.
- Long rendered prompts reach the agent in full.
- New GitHub agents receive their reply tool, and preserved legacy workflows dispatch again.
- The sidebar and breadcrumb stay on the page that is visible while the next one loads.
- Unsupported methods on the execution MCP route return 405 instead of an HTML page or a 500, and a daemon sending an invalid WebSocket close code no longer crashes Hub.

## 0.9.0 - 2026-09-04

### Added

- Linear connections and signed issue, assignment, and comment triggers, with scoped context and workflow replies.
- Optional invitation email delivery, account email verification, and password recovery for configured deployments.
- Cardless seven-day Hosted trials, live plan presentation, open signup, and initial organization creation.
- Daemon-backed model, execution mode, and thinking-option selection in trigger setup.
- Dashboard help links, trial countdowns, and guided daemon setup from empty states.

### Changed

- Hosted configuration now centers on organization-level, single-agent triggers with an equivalent visual editor and YAML document. Existing project workflows migrate at startup, while advanced multi-step workflows remain runnable as YAML.
- Trigger setup requires explicit daemon, agent, model, execution mode, and thinking choices when those capabilities are available.
- Daemon enrollment separates presence from workflow execution through explicit permissions while remaining compatible with legacy scope-based daemons.
- Dashboard navigation, copy hierarchy, and loading states now preserve the current scope and page shape.

### Fixed

- Self-hosted Hub login and browser mutations honor the configured public origin behind TLS-terminating proxies.
- Discord and Slack thread context retains the conversation's root message after pagination and truncation.
- Daemon event-processing failures no longer escape their observer boundary and terminate Hub.
- Project-to-organization trigger migration preserves provider routing and repairs previously omitted implicit routes.
- Existing managed PostgreSQL databases start without requiring access to the `postgres` maintenance database.
- Failed provider connections return to Connections with the relevant recovery guidance.

## 0.8.0 - 2026-08-25

### Added

- Pull-request-created and pull-request-label-added workflows now receive GitHub webhook deliveries.
- GitHub issue and pull-request triggers now react on the item with `eyes` when accepted, then `+1` on success or `-1` on failure.

### Fixed

- Workflows triggered by Discord, Slack, GitHub, or manual input can use capabilities owned by another provider without losing valid authority.
- Workflow preparation failures retain their actual safe reason instead of being reported as `daemon_unreachable`.
- Deleting a Discord trigger message no longer leaves Hub retrying an impossible terminal reaction.

## 0.7.0 - 2026-08-23

### Added

- A post-app onboarding step that gives operators the exact `paseo hub login` command, watches for their daemon to connect, and lands them in the Default project.
- An authenticated setup-resources API for guided clients to discover usable GitHub repositories, Slack workspaces, and Discord servers.

### Changed

- Textual triggers now preserve the complete message as `${{ paseo.prompt }}` while exposing parsed typed inputs separately.
- Startup logs print the complete browser URL for the running Hub.

### Fixed

- Legacy project Activity URLs redirect to the active organization's canonical Activity page.
- Trigger prompts no longer lose mentions, typed-input headers, surrounding whitespace, or text before a suffix mention.

## 0.6.0 - 2026-08-21

### Added

- Explicit GitHub triggers for created issues, pull requests, issue comments, pull request comments, and labels added to issues or pull requests.
- Case-insensitive GitHub label filters for the label changed by an event and the labels currently present on an issue or pull request.

### Changed

- GitHub App onboarding now includes pull request events. Existing GitHub trigger names remain compatible with their previous behavior.

## 0.5.1 - 2026-08-20

### Fixed

- Production startup ignores `.env` files, so zero-configuration launches use embedded storage even when run from a directory containing unrelated database settings.

## 0.5.0 - 2026-08-20

### Added

- A zero-configuration local start with an embedded PGlite database, generated durable authentication secret, and first-run operator account setup.
- Browser-guided GitHub, Slack, and Discord app onboarding.
- Slack Socket Mode for local bots that do not have a public URL.
- A published `@getpaseo/hub` package that runs with `npx @getpaseo/hub`.

### Changed

- Embedded Hub data now lives under `$XDG_DATA_HOME/paseo-hub`, falling back to `~/.local/share/paseo-hub`.
- Configuration deployment can create or restore its implicit target project.

### Fixed

- Slack username allowlists resolve consistently during provider setup.

## 0.4.0 - 2026-08-12

### Added

- Execution-scoped worktree branch templates with `${{ paseo.execution.id }}` for unique branches that remain stable through retries and recovery.
- Structured server logs for connection callbacks, provider event intake and routing, and workflow failures without recording event payloads or credentials.
- A ready-to-adapt single-repository team bot example.

### Changed

- Provider reactions now follow the workflow run instead of each step, preventing duplicate reactions in multi-step workflows.

### Fixed

- Discord replies create or reuse one conversation thread, and explicitly requested context includes the directly referenced message.
- Terminal workflow notifications are not lost when recovery and completion overlap.

## 0.3.0 - 2026-08-10

### Added

- Multi-file configuration bundles with named environments, named agents, reusable prompt partials, and independently routed workflows.
- Explicit `${{ paseo.context }}` access for provider context without rewriting `${{ paseo.prompt }}`.
- Step-scoped GitHub credentials with repository, permission, and duration controls.
- Safe routing reasons for known events that no workflow accepted.

### Fixed

- Self-hosted sign-in works over explicitly configured remote HTTP origins.
- GitHub App identity lookup uses scoped authentication and avoids public API rate limits.
- Daemon enrollment names are derived consistently from hostnames.

## 0.2.0 - 2026-08-09

### Added

- Browser-based project configuration editing, including prompt partials and GitHub-backed configuration.
- Durable Hub login support for the Paseo CLI.
- Provider-specific passthrough options with provider-owned validation.
- Scoped preapproval for the exact Hub MCP tools authorized by each workflow step.

### Changed

- Project selection and configuration flows are clearer in the dashboard.

### Fixed

- Prompt partials remain available when configuration authority changes.
- Long configuration files and GitHub source controls remain usable in the configuration editor.

## 0.1.0 - 2026-08-07

### Added

- Self-hosted automation for Paseo daemons with durable PostgreSQL-backed workflows.
- Discord, Slack, GitHub, and manual triggers for multi-step agent workflows.
- Project configuration through the dashboard, GitHub synchronization, prompt partials, and `paseo hub deploy`.
- Organization authentication, daemon enrollment, API keys, and scoped access controls.
- Stripe billing, organization usage visibility, and operator-managed plan limits.
- A versioned public API with an OpenAPI 3.1 specification and interactive reference.
