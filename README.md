<p align="center">
  <img src="https://paseo.sh/logo.svg" width="64" height="64" alt="Paseo logo">
</p>

<h1 align="center">Paseo Hub</h1>

<p align="center">Run coding agents from GitHub, Linear, Slack, and Discord on your own Paseo daemons.</p>

<p align="center">
  <a href="https://paseo.sh/docs/hub">Docs</a> ·
  <a href="https://github.com/getpaseo/paseo">Paseo</a> ·
  <a href="LICENSE">Apache 2.0</a>
</p>

> [!WARNING]
> Paseo Hub is in early development. Expect breaking changes and data loss. [Join the Paseo Discord](https://discord.gg/jz8T2uahpH) to learn more about the project.

Paseo Hub is the self-hosted automation layer for [Paseo](https://paseo.sh). Connect the services where work arrives and run agents on the machines where your development environments already live.

- **Your machines:** Hub dispatches to Paseo daemons on your laptop, devbox, or build server.
- **Your configuration:** Keep triggers, environments, permissions, and prompts in version control.
- **Your services:** Start agents from GitHub, Linear, Slack, Discord, or manual runs.
- **One audit trail:** See every event, configuration revision, execution, and result.

```text
 GitHub ─┐                 ┌─ laptop
 Linear ─┼─ Paseo Hub ────┼─ devbox
 Slack  ─┤                 └─ build server
 Discord ┘
```

## Quick start

You need Node.js 26 and [Paseo installed and running](https://paseo.sh/docs). Hub is tested with Paseo daemons 0.9.1 through 0.22.4.

```sh
npx @getpaseo/hub
```

Open the local URL printed by Hub. Create the operator account, then follow the browser setup to connect GitHub, Slack, or Discord. Slack Socket Mode works without a public URL.

From the repository where agents should work, run:

```sh
paseo hub init
```

Choose the local Hub URL when prompted. The guided setup connects your daemon, uses the default project created during onboarding, detects the selected app connection, writes a safe starter workflow, validates it, and offers to deploy it.

See the [Hub documentation](https://paseo.sh/docs/hub) for PostgreSQL, Docker, public URLs, environment-managed configuration, and production deployment.

## Develop locally

You need Node.js 26 and npm. A fresh checkout runs with an embedded database and no external services:

```sh
npm install
npm run dev
```

Open <http://localhost:3000>. Hub stores the embedded database and its generated authentication secret under `$XDG_DATA_HOME/paseo-hub`, falling back to `~/.local/share/paseo-hub`, and keeps both across restarts. Set `PASEO_HUB_DATA_DIR` to use a different directory, or set `DATABASE_URL` to use PostgreSQL instead:

```sh
DATABASE_URL=postgres://postgres:postgres@localhost:5432/paseo_hub npm run dev
```

Embedded mode supports one Hub process per data directory. Docker Compose continues to run Hub with PostgreSQL.

## Run with Docker Compose

You need Docker, Docker Compose, and a public HTTPS URL when connecting external providers.

```sh
git clone https://github.com/getpaseo/hub.git
cd hub
cp .env.example .env
```

Set these values in `.env`:

```dotenv
PASEO_HUB_APP_URL=https://hub.example.com
PASEO_BOOTSTRAP_ORGANIZATION=My organization
PASEO_BOOTSTRAP_OWNER_EMAIL=me@example.com
PASEO_BOOTSTRAP_OWNER_PASSWORD=replace-with-a-temporary-password
```

Hub generates and stores its authentication secret in the database. Advanced deployments may set
`PASEO_HUB_AUTH_SECRET` to override it without replacing the stored secret.

To keep API keys for workflows in Hub, set `PASEO_HUB_SECRETS_KEY`. See
[docs/stored-keys.md](docs/stored-keys.md).

Billing is optional: leave `STRIPE_SECRET_KEY` unset and Hub runs with no billing surface at all. See [docs/billing.md](docs/billing.md).

Email delivery is optional too: set `RESEND_API_KEY` and `RESEND_FROM` to email organization
invitations, signup verification links, and password-reset links through Resend. Configured
instances require new password accounts to verify their email before sign-in. Without delivery
configuration, managers retain the existing copy-and-share invitation workflow.

Then start Hub and PostgreSQL:

```sh
docker compose up -d
```

Open `PASEO_HUB_APP_URL`, sign in with the bootstrap account, and replace its temporary password. Connect a daemon with:

```sh
paseo hub connect https://hub.example.com
```

The upstream image is `ghcr.io/getpaseo/hub:latest`. This fork publishes tarballs on its
[GitHub Releases](https://github.com/skevetter/hub/releases) page instead of publishing an image.

See the [self-hosting guide](https://paseo.sh/docs/hub/self-hosting) for production deployment details.
For Linear setup and workflows, see the public [Linear app](https://paseo.sh/docs/hub/self-hosting/linear-app) and [Linear triggers](https://paseo.sh/docs/hub/triggers/linear) guides.
For this fork's agent scopes, delegation behavior and reauthorization requirements, see [Linear agents](docs/linear-agents.md).

## Behind a proxy

Behind a proxy such as Cloudflare, you can set `PASEO_HUB_ORIGIN_SECRET` and have the proxy send the
same value in an `x-paseo-origin-secret` request header. Hub then answers `403` to any request or
daemon WebSocket upgrade without it, except `/health`, and logs refusals as rate-limited
`http.origin_gate` warnings. Leave it unset to accept every request. Set
`PASEO_HUB_TRUSTED_CLIENT_IP_HEADER` (for example `cf-connecting-ip`) to the header your proxy uses
for the client address, together with the origin secret so that header always comes from the proxy.

## One Hub process per database

Run one Hub process for each database, with PostgreSQL or embedded storage. Two processes on one database are not supported. Workflow wakeups and script runs have no ownership fence between processes, so a second process can redeliver a wakeup or mark a running script as orphaned.

A deploy must stop the old process before it starts the new one. Do not run old and new side by side, and do not add replicas. A systemd unit with `Type=simple` and `systemctl restart` does this.

## Stop and restart

On SIGTERM or SIGINT, Hub stops accepting connections and new upgrades. Requests arriving
on existing connections receive HTTP 503 with `Retry-After: 1`. Hub closes daemon sockets
and drains admitted HTTP requests before stopping trigger sources, runtime resources, and
the database. Repeated signals are ignored. Structured logs show each stage and its elapsed time.
Disconnected response streams leave the request drain even while backpressured or while
their body cancellation is still pending.

`PASEO_HUB_SHUTDOWN_GRACE_MS` defaults to 10000 milliseconds and accepts whole numbers from
1000 to 40000. At that deadline, unfinished handlers receive HTTP 503 where headers have not
been sent, and remaining streams and sockets are cut. Late handler results cannot replace
that retryable response. Runtime teardown proceeds after the drain completes or expires.
Workflow state is durable and recovery resumes after restart. Interrupted work is not a
guarantee of exactly-once external effects.

`PASEO_HUB_SHUTDOWN_HARD_EXIT_MS` defaults to 15000 milliseconds and accepts whole numbers
from 1001 to 44000. It must exceed the grace budget. Hub exits with code 0 when all shutdown
stages finish before the grace deadline. It exits with code 1 after a stage fails or either
deadline is reached. The hard deadline forces exit even if a runtime drain never resolves.
Keep the service manager stop timeout above the configured hard deadline.

## Provider options and Hub tools

Workflow steps may pass a JSON-compatible, provider-native `agent.options` object. Hub preserves
the names and nesting exactly; the selected Paseo provider validates and applies them:

```yaml
agent:
  provider: codex
  model: gpt-5.5
  mode: full-access
  thinkingOptionId: high
  options:
    sandbox_workspace_write:
      writable_roots:
        - /var/cache/npm
      network_access: false
```

Options and modes are specific to the selected provider and are not portable. New triggers require
an explicit `mode`; `thinkingOptionId` may be omitted to use the provider default. Hub always grants
the execution-scoped `finish_execution` tool. Conversational triggers also receive an unlimited
event-native `reply` tool for progress and final responses. Provider or machine policy still
controls every unrelated tool. A read-only provider configuration is defense in depth; Hub output
authorization remains enforced by the execution MCP server.

### Scoped Slack and Discord tools

A trigger's `run.tools`, or a step's `tools`, grants an agent Slack or Discord tools for chosen
channels, whatever event starts it. Set it under **Slack and Discord access** on an
agent step, in the trigger editor's YAML view, or in `.paseo/triggers/*.yml`, with **read**, **post**, or both:

```yaml
run:
  tools:
    slack:
      connection: engineering-slack
      actions: [post]
      channels: [C012AB3CD]
    discord:
      connection: community-discord
      actions: [read, post]
      channels: ["123456789012345678"]
```

Use the integration slug and channel IDs. Discord thread and forum post access follows the
allowlist for their parent channel. Use a message URL or provide its channel and message IDs.
To load older messages, pass the tool's returned pagination value to the next read. When a grant
changes, use **New agent** or a new continuation
key for the next run. Hub checks the connection, action, and destination on every call and keeps
provider credentials on the server.

| Grant        | Hub MCP tools                                                                                                                                                                                                                           |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slack read   | `slack_list_channels` lists granted IDs. `slack_read` reads channel or thread messages.                                                                                                                                                 |
| Slack post   | `slack_post` posts to a channel or replies using its starter's `thread_ts`.                                                                                                                                                             |
| Discord read | `discord_list_channels` lists granted channels and forums. `discord_read` reads an exact ID or URL with thread context and attachment metadata. `discord_latest` scans recent messages, including active and recently archived threads. |
| Discord post | `discord_post` posts to a channel, replies in a thread, or starts a thread on a channel message.                                                                                                                                        |

## Scheduled triggers

Choose Schedule in the trigger editor to run agents daily or on selected weekdays, at one or more
local times. See [scheduled triggers](docs/scheduled-triggers.md) for setup, YAML, timezone rules,
and recovery behavior.

## Authenticated webhooks

Send messages and structured data from your services to a named trigger with a scoped API key.
See [authenticated webhook triggers](docs/webhooks.md) for setup, curl, Node.js and Python
examples, identity restrictions, retry guidance, limits and payload retention.

## Script actions

A trigger can run a shell script on the daemon's host instead of starting an agent. Choose Script
under Action in the trigger editor. See [script actions](docs/script-actions.md) for the YAML, the
permissions a daemon must grant, the limits of the terminal wrapper, and the security checks.

## Testing a trigger

**Test** on a trigger's page runs it on an event Hub already received, and holds back Hub's replies
unless you ask for them. See [testing a trigger](docs/testing-a-trigger.md).

## Unattended prompts

Claude sometimes ends its turn without calling `finish_execution`, and the run then fails at its
idle timeout. See [writing unattended prompts](docs/unattended-prompts.md) for the prompt line that
prevents it and the `complete_on_turn_end` option that completes such a run.

## Public API

Each Hub serves a self-hosted API reference at `/api/reference` and its generated OpenAPI 3.1 contract at `/api/openapi.json`. The short [public API guide](docs/public-api.md) covers CLI login, versioning, credential scopes, and request correlation.

## License

Apache-2.0
