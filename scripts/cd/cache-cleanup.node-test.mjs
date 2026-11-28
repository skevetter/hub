import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(
  new URL("../../.github/workflows/cache-cleanup.yml", import.meta.url),
  "utf8",
);

test("cleans only the closed pull request's caches with the narrowest token", () => {
  assert.match(workflow, /^on:\n {2}pull_request:\n {4}types: \[closed\]\n/mu);
  assert.doesNotMatch(workflow, /pull_request_target|workflow_run|actions\/checkout/u);
  assert.match(workflow, /^permissions: \{\}$/mu);
  assert.equal(workflow.match(/^ {6}\w[\w-]*: (?:read|write)$/gmu).join(), "      actions: write");
  assert.match(
    workflow,
    /^ {4}if: github\.repository == 'skevetter\/hub' && github\.event\.pull_request\.head\.repo\.full_name == github\.repository$/mu,
  );
  assert.match(
    workflow,
    /run: gh cache delete --all --succeed-on-no-caches --ref "refs\/pull\/\$PR_NUMBER\/merge" --repo "\$GITHUB_REPOSITORY"$/mu,
  );
  assert.match(workflow, /PR_NUMBER: \$\{\{ github\.event\.pull_request\.number \}\}/u);
});
