# Maintaining Paseo Hub

This guide covers repository operations for maintainers. Product usage belongs in the
[public Hub documentation](https://paseo.sh/docs/hub); architecture decisions live under
[`docs/`](docs/).

## Verify a change

1. Pull requests run [CI](.github/workflows/ci.yml): static checks, Docker smoke, and six
   unit shards. Static builds Hub, checks migrations and packaging, runs script tests and
   the built-only tests, and confirms the six shards and built-only tests cover every test
   file exactly once. Static runs regular lint and the lint ratchet. The ratchet lints the whole tree with
   `oxlint.ratchet.json` and compares the findings with `lint-baseline.json`. Only an
   increase fails: a count above the baseline's allowance for that path and rule, a moved file
   that still has findings and whose new path is not in the baseline, or a baseline higher than
   the comparison base's. A fix that leaves the baseline higher passes and is reported, and the
   unused allowance stays until the baseline is lowered. Lower the baseline in its own change, and move the paths of
   a rename or move, with `npm run lint:ratchet -- --update`, which never raises a count.
2. On pull requests, UI paths also trigger six browser shards, Hub integration paths
   trigger Hub E2E, and workflow paths trigger workflow and shell lint. The required check
   checks the results for the jobs that apply.
3. [Nightly](.github/workflows/nightly.yml) runs all six browser shards and Hub E2E
   regardless of changed paths. It skips static checks, Docker smoke, unit shards, and
   workflow lint.

```sh
npm run typecheck
npm run lint
npm run lint:ratchet
npm run knip
npm run format:check
npm run test:parallel
npm run db:check
npm run build
npm run docker:smoke
npm run test:e2e:browser
npm run test:e2e:hub:source
```

The source-built browser and Hub suites use the exact Paseo commit in `PASEO_E2E_COMMIT`.
When a Hub change depends on a Paseo protocol or CLI change, update that immutable SHA and
prove the combined contract before merging. Do not replace it with a branch or another mutable
reference.

Use the repository formatter through `npm run format` or `npm run format:files`. This repository
uses Oxfmt, not Prettier.

The Node build and typechecks call `typescript-native`'s TypeScript 7 launcher directly because
the `tsc` on npm's PATH can point to TypeScript 6. Scripts and tests that import `typescript` use
the TypeScript 6 JavaScript API.

## Adding a table

1. Put a feature's tables in `src/<feature>/db-schema.ts` and its queries in `src/<feature>/store.ts`,
   as `alerts` and `stored_keys` do. Nothing new goes on `Database` or `PgDatabase`: expose the store
   as one property such as `database.alerts`, raise the number in `scripts/database-members.json`
   for it, and say so in the pull request.
2. `npm run db:generate` writes the migration and `src/db/feature-schemas.ts`. `npm run db:check`
   verifies both, and that the journal is in order.
3. When another migration reaches `main` first, merge `main` and run
   `npm run db:rebase-migration`. It works in the middle of a conflicted merge: resolve the other
   conflicts first, and it replaces `drizzle/` itself. Never edit a migration that is on `main`.

## Publish a release

[Main checks](.github/workflows/main-check.yml) runs CI on every pushed commit, outside the
release lock, so the checks of one merge run while the previous release packs and deploys.
[Main](.github/workflows/main.yml) waits for that run's required check, then packs that exact
commit in a scratch checkout. If the check failed on a flake, re-run the failed jobs of the Main
checks run first, then the failed job of the Main run. The version comes from Conventional Commits. The checkout's version stays
unchanged. The package job extracts the tarball, runs `npm ci --omit=dev --legacy-peer-deps`,
and checks the production tree against the bundled shrinkwrap before
it can be published. The build branch produces a workflow artifact. Only `main` creates a tag and
GitHub Release with the tarball and its checksum. Main release runs serialize planning,
packing, and publishing. Publish attests the verified tarball. Manual deployment checks
the downloaded checksum and attestation for the requested main commit.

Push path classification compares against the latest reachable stable-form `v*` tag, or the
previous push SHA if none exists. Changes limited to the [no-ship paths](scripts/cd/ship-paths.mjs),
such as docs, tests, and repository tooling, skip publishing and deploying. If the last release was
paused or failed after tagging, a no-ship push does not retry it. Start the published release
manually from `main` with its exact SHA.

Automatic deploys take a backup, install, and check the service. A failed smoke check rolls back
and pauses deployment. A release the host cannot download is tried three times before it counts as
failed. Mark incompatible migrations and persisted data changes `rollback-unsafe`
on the PR. The pipeline publishes held releases as prereleases. It keeps the hold on subsequent
releases until a successful manual deploy promotes a prerelease. A held prerelease never rolls
back automatically. A manual dispatch of a stable release can roll back automatically. Only the
repository owner can run `cd-control rollback` or `unpause`. See the `cd-alert` issues for failed
or held releases.

### Deployment runbook

Check the Actions run list after dispatching `rollback` or `unpause`. GitHub may cancel an older
pending job in the same concurrency group when a newer one queues. An owner control can replace a
pending deploy, and a later deploy can replace a pending owner control.

1. The first release after the legacy baseline is held without scanning historical migrations or
   PR labels. Run `cd-control status` and `selftest`, then `unpause`. Dispatch
   [Main](.github/workflows/main.yml) from `main` with the held release's exact SHA.
2. If the first deploy or a later held release fails before it is recorded, dispatch `rollback`
   in [CD control](.github/workflows/cd-control.yml) from `main`. The job waits for recovery and
   runs host smoke on the restored version, which can be the bootstrap build. Check the step
   summary. The job re-applies and verifies the pause even if rollback fails. If it cannot
   confirm the pause, check `cd-control status` and pause deploys before proceeding.
3. If the workflow is unavailable, an administrator can run
   `sudo /usr/local/sbin/hub-deploy-root rollback` on the host. Run
   `sudo /usr/local/sbin/hub-deploy-root wait 60` until it reports `done`; stop on `failed`.
   Then run `sudo /usr/local/sbin/hub-deploy-root smoke <previous>` with the rollback reply's
   `to` version. Leave deploys paused while investigating.
4. Once the fix or revert is ready, run `cd-control unpause`, then use **Re-run failed jobs**
   on the run that holds the fix. The workflow refuses older releases. Dispatching the SHA
   already recorded as running only runs smoke.
5. With squash merges, put `!` in the Conventional Commit title for a major bump. The squash
   commit has no breaking-change footer.

### Accepted limits

- Holds are stored in the GitHub Release prerelease flag. Anyone with repository write access
  can change that flag.
- If the newest legacy `v0.*` tag is itself a held prerelease, it becomes the legacy scan
  baseline and its own migrations are not scanned.
- Path classification trusts release tags. The settings step applies a ruleset that protects
  `v*` tags.
- A runner killed without running its signal traps can leave an accepted install unrecorded.
  Use `cd-control status` to see the running version and reconcile it.

### GitHub settings checklist

- [ ] Store deploy secrets only in the `production` environment, never at repository level.
- [ ] In the `production` environment, set **Deployment branches and tags** to
      **Selected branches and tags** and allow only the branch `main`. A workflow edited on another
      branch must not be able to use the production secrets.

## Update public documentation

Public Hub documentation lives in `getpaseo/paseo` under `public-docs/`. Open a companion PR
when an API, interface, or user-facing workflow change affects what users need to know or do.
Internal changes and fixes that restore expected behavior do not require new public docs.
If existing documentation becomes inaccurate, correct it with the smallest necessary edit.

Document the intended public experience, not internal architecture or maintainer process.
Keep each addition tied to a reader’s task; omit details that do not help them complete it.
