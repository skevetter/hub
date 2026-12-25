# Repeating steps

`repeat` runs a range of steps again while a condition holds, a set number of times at most. Write
it on the **last** step of the range.

```yaml
name: fix-until-green
on:
  manual.run:
    filters:
      from_users: [alice]
target:
  daemon: your-daemon
  cwd: /workspace/app
steps:
  - id: change
    agent: { provider: claude, mode: default }
    prompt: Make the change, push a branch and report the commit sha.
    output:
      schema:
        type: object
        properties: { sha: { type: string } }
        required: [sha]
  - id: ci
    wait:
      github_checks:
        connection: your-github
        repo: acme/app
        ref: "${{ previous('fix').outputs.sha || steps.change.outputs.sha }}"
  - id: fix
    if: "${{ steps.ci.outputs.conclusion == 'failure' }}"
    agent: { provider: claude, mode: default }
    continuation: { mode: key, key: "fix-${{ paseo.prompt }}" }
    prompt: "CI failed: ${{ steps.ci.outputs.failed }}. Fix it, push, and report the new sha."
    output:
      schema:
        type: object
        properties: { sha: { type: string } }
        required: [sha]
    repeat:
      from: ci
      while: "${{ steps.ci.outputs.conclusion == 'failure' }}"
      max: 3
```

| Key            | Meaning                                                                                                   |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| `from`         | The first step of the range: this step or an earlier one.                                                 |
| `while`        | Read when the range finishes. It may read this step, any step before it, inputs and values.               |
| `max`          | How many passes there may be in all, from 2 to 10.                                                        |
| `on_exhausted` | What happens when the last pass still wants another: `fail` (the default) or `continue` to the next step. |

The **Push and fix until CI passes** template in the trigger editor writes a trigger like this.

`repeat` is not a retry. A step that fails or times out ends the run, inside a range too.

## Reading the pass before

`${{ steps.<id>.outputs.<name> }}` still reads only earlier steps, and gives the latest pass.
`${{ previous('<id>').outputs.<name> }}` reads what a step of the same range wrote in the pass
before. It is null on the first pass and when that step was skipped, so `||` can name a fallback.
It works only between steps of one range, and not where authority is set or in `values`.

## Passes

Each pass is new: an agent step starts a new agent unless it names a `continuation`, a delay waits
again, and an approval asks again. The run keeps one [concurrency](concurrency.md) slot and stays
on the daemon it started on. Cost limits are checked before each step, as in any run.

Ranges cannot overlap or nest. A run may take at most 60 steps counting every pass, and when
`max_runtime` is not set, the run deadline counts each step in a range `max` times, up to 24 hours.

## Rolling back

A Hub release without `repeat` cannot read a trigger that uses it, or a run that has looped. Remove
`repeat` from your triggers before rolling Hub back past this release.

## Reading a repeated run

The run page shows the latest pass, marked "Pass 2 of 3", and each earlier pass in a section of its
own. A run which gave up reads "Still failing after 3 passes". The timeline names a later pass of a
step `ci, pass 2`.

The API's steps carry `iteration`. `GET /api/v1/runs/{id}` lists the latest pass, and the earlier
ones too with `?history=true`. `costUsd` counts every pass either way.
