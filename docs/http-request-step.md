# HTTP request step

A request step calls an HTTPS API from Hub. It needs no agent and no script, so a workflow can hand
an agent's answer to any service that accepts an HTTP request.

Add it as a **Request** step in the trigger form, or write it under `steps` in the YAML. A single
`run` cannot be a request.

```yaml
name: comment-summary
on:
  manual.run:
    filters:
      from_users: [your-user]
inputs:
  issue:
    type: number
    required: true
target:
  daemon: your-daemon
  cwd: /workspace/webapp
steps:
  - id: summarize
    agent:
      provider: codex
      mode: full-access
    prompt: Summarize the open work in this repository.
    output:
      schema:
        type: object
        properties:
          summary: { type: string }
        required: [summary]
  - id: comment
    github:
      connection: your-github
      repositories: [acme/webapp]
      permissions:
        issues: write
    request:
      method: POST
      url: https://api.github.com/repos/acme/webapp/issues/${{ paseo.inputs.issue }}/comments
      headers:
        accept: application/vnd.github+json
        authorization: Bearer ${{ paseo.connections.your-github.token }}
      body:
        body: ${{ steps.summarize.outputs.summary }}
    max_runtime: 30s
```

| Field         | Meaning                                                                      |
| ------------- | ---------------------------------------------------------------------------- |
| `id`, `if`    | As on any step.                                                              |
| `max_runtime` | How long the request may take. Defaults to `30s`, at most `5m`.              |
| `github`      | Optional repository and permission scope for a GitHub connection's token.    |
| `method`      | `GET`, `POST`, `PUT`, `PATCH`, or `DELETE`. A `GET` has no body.             |
| `url`         | An `https` URL. The host is literal. The path and query may use expressions. |
| `headers`     | Literal values, a connection's token, or a [stored key](stored-keys.md).     |
| `body`        | Text, sent as `text/plain`, or a YAML object or list, sent as JSON.          |

`url` and `body` may read `paseo.prompt`, `paseo.inputs`, `values`, and `steps.<id>.outputs` of
earlier steps. They cannot read `paseo.context`. In a URL each value is percent-encoded, so it stays
in the path segment or query value it was written in. In a JSON body, a string that is one whole
expression keeps the value's type, and Hub builds the JSON, so text from an event cannot change its
shape.

## Using the response

The step records `status`, `body`, and `truncated`. A later step reads them as
`steps.comment.outputs.status` or `steps.comment.outputs.body.id`. A JSON response is parsed. Hub
keeps the first 64 KiB.

A 2xx status succeeds. Any other status, including a redirect, fails the run. Organization owners
and admins see the response in the run history. Other members do not.

## What a request can reach

- Only `https`, and only public addresses. Hub refuses loopback, private, link-local, and carrier
  ranges, and its host's own addresses. It checks the address it actually connects to.
- Redirects are not followed.
- A request is sent once. If Hub restarts while sending, the step fails as interrupted and is not
  repeated, because the service may already have received it.

## Credentials

A header can carry a [stored key](stored-keys.md) for a service without a connection. It can also carry the token of a Hub connection with `${{ paseo.connections.<slug>.token }}`. Hub
sends each token only to its own service:

| Connection | Host                                      | Header           |
| ---------- | ----------------------------------------- | ---------------- |
| GitHub     | `api.github.com`, `uploads.github.com`    | `Bearer <token>` |
| Slack      | `slack.com`                               | `Bearer <token>` |
| Linear     | `api.linear.app`                          | `Bearer <token>` |
| Discord    | `discord.com`, limited as described below | `Bot <token>`    |

Hub mints a GitHub token for one request and revokes it afterward. Add a step-level `github` block
to limit that token to the repositories and permissions the request needs. In the form, use
**GitHub access**. The connection must match the token named in the headers, and the URL must use
one of the GitHub hosts above. Hub sends nothing if it cannot mint the token. See
[GitHub authority](workflow-authority.md#github-authority) for defaults and repository rules. Opening a
pull request in a private repository needs `contents: read` as well as `pull_requests: write`.

Without the block, the token has the permissions of the GitHub App installation. A Slack or Linear
token is the connection's own, with the scopes you granted when you connected it.

### Open a GitHub pull request

This step asks for only what opening the pull request needs. The `head` branch must already exist on
GitHub.

```yaml
- id: open-pull-request
  github:
    connection: your-github
    repositories: [acme/webapp]
    permissions:
      contents: read
      pull_requests: write
  request:
    method: POST
    url: https://api.github.com/repos/acme/webapp/pulls
    headers:
      accept: application/vnd.github+json
      authorization: Bearer ${{ paseo.connections.your-github.token }}
    body:
      title: ${{ steps.summarize.outputs.summary }}
      head: your-branch
      base: main
```

### Post a Slack message

```yaml
- id: announce
  request:
    method: POST
    url: https://slack.com/api/chat.postMessage
    headers:
      authorization: Bearer ${{ paseo.connections.your-slack.token }}
      content-type: application/json; charset=utf-8
    body:
      channel: C0123456789
      text: ${{ steps.summarize.outputs.summary }}
```

Slack answers HTTP 200 even when it refuses a message, and the step then succeeds. The reason is in
`steps.announce.outputs.body.error`, and `steps.announce.outputs.body.ok` is `false`.

The **Summarise the week to Slack** template in the trigger editor posts an agent's summary this way.

### Create a Linear issue

```yaml
- id: file-issue
  request:
    method: POST
    url: https://api.linear.app/graphql
    headers:
      authorization: Bearer ${{ paseo.connections.your-linear.token }}
    body:
      query: >-
        mutation($input: IssueCreateInput!) {
          issueCreate(input: $input) { success issue { identifier url } }
        }
      variables:
        input:
          teamId: your-team-id
          title: ${{ steps.summarize.outputs.summary }}
```

Linear also answers HTTP 200 for most GraphQL errors. Read `steps.file-issue.outputs.body.errors`.

### Discord

One bot serves every connected Discord server, so Hub limits its token to the server of the
connection you name. The URL must be one of these, under `https://discord.com/api/v10`:

- `/channels/{channel}`, `/channels/{channel}/messages`, `/channels/{channel}/messages/{message}`,
  and the threads of a channel or message.
- `/guilds/{server}`, `/guilds/{server}/channels`, and `/guilds/{server}/threads/active`.

A body must be a JSON object without `message_reference`. Direct messages are not reachable.

### What Hub keeps

Hub does not store or log request headers or bodies, and replaces a token with `***` if a response
repeats it. A literal header is part of the trigger's YAML and visible to people who manage triggers.
Do not paste a secret there. Use a [stored key](stored-keys.md).
