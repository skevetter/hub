# Services

Hub knows how to talk to Sentry, PagerDuty, Notion, Jira Cloud, GitLab and Trello. A service in this
catalog is only a head start: it fills in a [stored key](stored-keys.md) and writes
[request steps](http-request-step.md) you can read and change. It grants nothing by itself, and it
needs stored keys to be turned on.

## Add a key

Under **Settings**, **Stored keys**, choose **Add a service key** and pick the service. The form says
where to create the key and fills in the name and hosts, which you can change. Jira asks for your own
host and account email, and Trello for its API key and token. Hub stores one ordinary key.

A key with the service's name and hosts has a **Test** button. It sends one read from Hub with the
key and shows only the status code. Jira, for example, is read at `/rest/api/3/myself`.

## Add an action to a trigger

In the trigger editor, **Add from a service** appends a request step for an action. The form shows
it as a step, or the editor switches to the YAML view when the form cannot show it. Words in capitals, such as `SENTRY_ORG`, are yours to replace. Saving refuses a
trigger which still has one. Read each service's API documentation before adding fields to a body.

For Jira the same list can add Atlassian's MCP server to an agent step. An MCP server is started by
the daemon, so the daemon machine receives the key and Paseo keeps it in the agent's configuration
there. The other services' hosted MCP servers sign in with OAuth, which stored keys cannot do.

Two templates on a new trigger end in a service action: **Page on-call when a run fails**
(PagerDuty) and **Write a daily summary to Notion**. Choose the working directory, agent and mode
first.

## Add a service to the catalog

Add a file under `src/services/definitions/`, list it in `src/services/catalog.ts`, and add any new
placeholder to `src/services/placeholders.ts`. Take each endpoint from the service's current
documentation and link it at the top of the file.
