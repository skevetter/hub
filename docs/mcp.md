# Hub tools for agents

Each Hub serves an MCP server at `/api/v1/mcp` (streamable HTTP), so an agent can work with your
triggers and runs without writing HTTP calls.

Give it a credential from **Settings, API keys**, or the one `paseo hub login` stored. For Claude
Code:

```sh
claude mcp add --transport http paseo-hub "$PASEO_HUB_URL/api/v1/mcp" \
  --header "Authorization: Bearer $PASEO_HUB_KEY"
```

| Tool                           | Scope                    |
| ------------------------------ | ------------------------ |
| `list_triggers`                | `configuration:validate` |
| `validate_trigger`             | `configuration:validate` |
| `install_trigger`              | `configuration:install`  |
| `change_triggers`              | `configuration:install`  |
| `list_trigger_revisions`       | `configuration:validate` |
| `resume_trigger`               | `configuration:install`  |
| `run_trigger`                  | `runs:dispatch`          |
| `list_runs`, `get_run`         | `runs:read`              |
| `stop_run`                     | CLI login only           |
| `rerun_run`, `answer_approval` | `runs:dispatch`          |
| `list_projects`                | `projects:read`          |
| `list_configuration_resources` | `configuration:validate` |
| `list_setup_resources`         | `configuration:validate` |

A tool does exactly what the [public API](public-api.md) operation behind it does, with the same
scopes and limits, and returns the same JSON. Deleting with `change_triggers` needs a CLI login.
Give an agent only the scopes its job needs.

A refusal, such as a missing scope, arrives as a tool result marked `isError` whose body holds the
API's problem with `"status": 403`. The HTTP response of the MCP call itself is not a 403. Only a
missing or revoked credential is refused over HTTP, with 401.

`list_triggers` returns a summary by default: name, whether it is on, its event and its last run
(the last run needs `runs:read`). For the YAML, pass `view: "full"`, with `name` for one trigger.

`get_run` returns each step's result, failure reason, cost and `agentReply`, what the agent had
said when the step ended. Text it wrote after calling `finish_execution` is not kept. `notes` says
why each empty field is empty.
