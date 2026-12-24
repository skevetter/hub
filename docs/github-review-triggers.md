# Review triggers

Two events let an agent answer review feedback without anyone writing a mention:

- `github.pull_request_review_submitted` starts a run when someone submits a review.
- `github.pull_request_review_comment_created` starts a run when someone comments on the diff.

```yaml
name: address-review
enabled: true
on:
  github.pull_request_review_submitted:
    connection: github
    filters:
      repo: acme/app
      review_states: [changes_requested, commented]
      from_users: ["*"]
run:
  target:
    daemon: my-daemon
    cwd: /workspace/app
  max_runtime: 30m
  idle_timeout: 5m
  agent: codex
  prompt: |
    Address this review, including its inline comments.
    ${{ paseo.prompt }}
    ${{ paseo.context }}
```

The GitHub App needs the **Pull request review** and **Pull request review comment** events and the
**Pull requests** permission. An App made with Hub's setup guide with event triggers already has
them.

## Which one to use

A review with five inline comments is one submitted review and five comments. Use
`review_submitted` for one run per review; the agent reads the inline comments from GitHub with
`github.review.id`. Use `review_comment_created` for one run per comment, each with its place in
the diff. Enabling both starts both.

`review_states` accepts `approved`, `changes_requested` and `commented`. Omit it for any state.

## Loops

An agent that replies to a review raises these events again. For that reason `from_users: ["*"]`
does not cover the pull request's author or the Hub App's own bot. To react to either, name the
login in `from_users`. If the agent replies under a named login, it can start itself again: keep
its login out of the list. An agent that replies under any other account is covered by `"*"`, so
list the reviewers by name in that case.

## Context

`paseo.prompt` is the review or comment text. `paseo.context` adds, under `github`:

- `review`: `id`, `state`, `body`, `url`, `commit_id`.
- `review_comment`: `id`, `review_id`, `in_reply_to_id`, `body`, `path`, `line`, `start_line`,
  `original_line`, `side`, `diff_hunk`, `commit_id`, `url`. `line` is `null` when the comment is
  outdated. A long `diff_hunk` keeps its last 4000 characters.

`github.item` names the pull request, so `progress_message` and conversation continuation use it.
Review text, paths and diff hunks are written by other people. Treat them as data.
