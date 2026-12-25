# MCP servers for an agent step

An agent step can be launched with other MCP servers beside Hub's own tools. Nothing is added unless
the trigger names it. Write them in the trigger's YAML, under `run` or under an agent step; the form
editor does not edit them yet and keeps them as written.

```yaml
run:
  target: { daemon: your-daemon, cwd: /workspace/webapp }
  agent: { provider: claude, mode: default }
  prompt: Look up the open issues in the docs server.
  mcp_servers:
    docs:
      type: http
      url: https://docs.example.com/mcp
      allow_tools: [search]
    github:
      type: http
      url: https://api.githubcopilot.com/mcp/
      headers:
        Authorization: "Bearer ${{ paseo.connections.your-github.token }}"
    files:
      type: stdio
      command: npx
      args: [-y, "@modelcontextprotocol/server-filesystem", /workspace/webapp]
```

## Fields

`type` is `http`, `sse` or `stdio`. A server name uses lowercase letters, digits, `-` and `_`; `hub`
is taken.

| Field         | Types         | Meaning                                                                |
| ------------- | ------------- | ---------------------------------------------------------------------- |
| `url`         | `http`, `sse` | An `https` URL. `http` is accepted only for `localhost`.               |
| `headers`     | `http`, `sse` | Request headers.                                                       |
| `command`     | `stdio`       | A program the daemon machine runs as its own user.                     |
| `args`        | `stdio`       | Its arguments.                                                         |
| `env`         | `stdio`       | Its environment variables.                                             |
| `allow_tools` | all           | Tools the agent may call without asking. No tool is allowed otherwise. |

`url`, `command` and `args` are literal. No field reads event data.

Whether an unlisted tool is refused or asks for approval depends on the provider and its mode. A run
nobody watches cannot answer a permission prompt, so list the tools it needs in `allow_tools`, or
choose a mode that allows them. A provider that takes no tool policy, such as `omp`, ignores
`allow_tools`.

## Secrets

A header or variable whose name holds a credential (`Authorization`, `Cookie`, or a name containing
`token`, `secret`, `password` or `api-key`) must use `${{ paseo.connections.<slug>.<value> }}`, or in
`headers`, `${{ paseo.keys.<name> }}`. Hub refuses a pasted value when the trigger is saved.

Hub resolves the reference when the step launches. It stores the reference, never the value, and
revokes a minted token when the run ends. The daemon receives the value to start the server, and
Paseo keeps the agent's configuration on the daemon machine.

In `headers`, a connection's token is sent only to its own service. Today that is a GitHub connection
with `api.githubcopilot.com`. For other services, use a [stored key](stored-keys.md), which is sent
only to the hosts it was saved for, over `https`. `env` takes no stored key, because Hub cannot know
where the program sends it. Connection tokens in `env` are not limited by host, as with a step's
`env`.

Steps which share one conversation must list the same MCP servers.
