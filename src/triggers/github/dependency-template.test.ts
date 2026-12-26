import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { NormalizedGitHubEvent } from "../../auth/github-events.js";
import { compileTriggerDocument } from "../configuration/index.js";
import { WORKFLOW_TEMPLATES } from "../configuration/workflow-template-list.js";
import { fillWorkflowTemplate } from "../configuration/workflow-templates.js";
import { matchTriggers } from "./match.js";

const template = WORKFLOW_TEMPLATES.find(({ id }) => id === "judge-dependency-update");
assert.ok(template !== undefined);
const filled = fillWorkflowTemplate(template, {
  DAEMON: "devbox",
  CWD: "/srv/checkouts/webapp",
  CONNECTION: "acme-github",
  REPOSITORY: "acme/webapp",
  UPDATE_BOT: "renovate[bot]",
  FROM_USERS: "octocat",
});
assert.equal(filled.status, "ok");
const config = {
  triggers: compileTriggerDocument(filled.status === "ok" ? filled.yaml : "").events,
};

function pullRequest(
  action: "opened" | "labeled",
  sender: string,
  { label, repo = "acme/webapp" }: { label?: string; repo?: string } = {},
): NormalizedGitHubEvent {
  return {
    id: "delivery-1",
    type: "pull_request",
    repo,
    repositoryId: 7,
    installationId: 42,
    payload: {
      action,
      sender: { login: sender },
      ...(label === undefined ? {} : { label: { name: label } }),
      pull_request: {
        number: 12,
        title: "chore(deps): update dependency zod to v5",
        body: "Release notes",
        labels: label === undefined ? [] : [{ name: label }],
        user: { login: "renovate[bot]" },
      },
    },
    createdAt: "2026-12-26T00:00:00.000Z",
  };
}

const starts = (event: NormalizedGitHubEvent) => matchTriggers(config, event).length;

describe("the dependency update template", () => {
  it("starts for a pull request the update bot opens, and for no one else's", () => {
    assert.equal(starts(pullRequest("opened", "renovate[bot]")), 1);
    assert.equal(starts(pullRequest("opened", "octocat")), 0);
    assert.equal(starts(pullRequest("opened", "renovate[bot]", { repo: "acme/other" })), 0);
  });

  it("starts when the owner adds the judge label, and not for another label or person", () => {
    assert.equal(starts(pullRequest("labeled", "octocat", { label: "judge" })), 1);
    assert.equal(starts(pullRequest("labeled", "octocat", { label: "bug" })), 0);
    assert.equal(starts(pullRequest("labeled", "stranger", { label: "judge" })), 0);
    assert.equal(starts(pullRequest("labeled", "renovate[bot]", { label: "judge" })), 0);
  });
});
