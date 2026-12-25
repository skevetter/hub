# Stored keys

A stored key is an API key that Hub keeps for your workflows, so a trigger never contains it. Use
one for a service that has no Hub connection.

## Turn them on

Set `PASEO_HUB_SECRETS_KEY` to 32 or more random characters, for example from `openssl rand -hex 32`,
and restart Hub. Hub encrypts each key with it (AES-256-GCM) and does not keep it in the database.

Keep a copy. If you lose or change it, the saved keys cannot be read and you must save them again.

## Add a key

Organization owners and admins add keys under **Settings**, **Stored keys**. A key has:

- a name, such as `tracker`;
- the hosts it may be sent to, such as `api.example.com`. A port is part of the host, so write
  `example.com:8443` if the URL has one. There are no wildcards;
- a value, which Hub never shows again.

**Add a service key** fills this in for a [service Hub knows](services.md).

To change the hosts or the value, replace the key and type the value again. Deleting it makes the
triggers that use it fail until a key with that name is saved.

## Use a key

Write `${{ paseo.keys.<name> }}` in a header of an [HTTP request step](http-request-step.md) or of an
`http` or `sse` [MCP server](agent-mcp-servers.md):

```yaml
- id: file-ticket
  request:
    method: POST
    url: https://api.example.com/tickets
    headers:
      authorization: Bearer ${{ paseo.keys.tracker }}
    body:
      title: ${{ steps.summarize.outputs.summary }}
```

The run fails if the URL is not `https` or its host is not one of the key's. Keys cannot be used in a
URL, a body, `env`, or a prompt.

A request step sends the key from Hub and replaces it with `***` if the response repeats it. An MCP
server is started by the daemon, so the daemon machine receives the key and Paseo keeps it in the
agent's configuration there. Anyone who can edit triggers can use a key with its hosts, but cannot
read it through Hub.
