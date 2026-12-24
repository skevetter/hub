import { Octokit } from "octokit";
import { describe, expect, it, vi } from "vitest";
import type { NormalizedGitHubEvent } from "../../auth/github-events.js";
import { matchTriggers } from "./match.js";
import { createGitHubWorkflowRunClient, readWorkflowRun } from "./workflow-run.js";

function workflowRunEvent(
  run: Record<string, unknown> = {},
  action = "completed",
): NormalizedGitHubEvent {
  return {
    id: "delivery-1",
    type: "workflow_run",
    repo: "acme/app",
    repositoryId: 1,
    installationId: 2,
    createdAt: "2026-01-01T00:00:00.000Z",
    payload: {
      action,
      sender: { login: "octocat" },
      workflow_run: {
        id: 10,
        name: "CI",
        workflow_id: 20,
        run_number: 7,
        run_attempt: 1,
        event: "push",
        conclusion: "failure",
        head_branch: "main",
        head_sha: "abc123",
        html_url: "https://github.com/acme/app/actions/runs/10",
        head_repository: { id: 1 },
        pull_requests: [],
        ...run,
      },
    },
  };
}

function matches(event: NormalizedGitHubEvent, filters: Record<string, unknown> = {}) {
  const trigger = {
    name: "fix",
    on: "github.workflow_run_completed",
    filters: { conclusions: ["failure" as const], from_users: ["*"], ...filters },
  };
  return matchTriggers({ triggers: [trigger] }, event).length === 1;
}

describe("workflow run matching", () => {
  it("filters on result, branch and workflow name", () => {
    expect(matches(workflowRunEvent())).toBe(true);
    expect(matches(workflowRunEvent({ conclusion: "success" }))).toBe(false);
    expect(matches(workflowRunEvent(), { branches: ["main"], workflows: ["CI"] })).toBe(true);
    expect(matches(workflowRunEvent(), { branches: ["release"] })).toBe(false);
    expect(matches(workflowRunEvent(), { workflows: ["Nightly"] })).toBe(false);
  });

  it("ignores runs that have not completed", () => {
    expect(matches(workflowRunEvent({}, "requested"))).toBe(false);
  });

  it("does not let the wildcard cover a fork's run", () => {
    const fork = workflowRunEvent({ head_repository: { id: 99 } });
    expect(matches(fork)).toBe(false);
    expect(matches(fork, { from_users: ["octocat"] })).toBe(true);
  });
});

function clientReturning(data: unknown) {
  const request = vi.fn().mockResolvedValue({ data });
  const client = createGitHubWorkflowRunClient({
    createInstallationOctokit: () => {
      const octokit = new Octokit();
      vi.spyOn(octokit, "request").mockImplementation(request);
      return Promise.resolve(octokit);
    },
  });
  return { client, request };
}

function workflowTarget() {
  const run = readWorkflowRun(workflowRunEvent());
  if (run === undefined) throw new Error("expected a workflow run");
  return { installationId: 2, repo: "acme/app", repositoryId: 1, run };
}

describe("loop guard count", () => {
  const earlier = (run_number: number, conclusion: string) => ({
    run_number,
    conclusion,
    head_repository: { id: 1 },
  });

  it("counts failures back to the last success, skipping canceled runs", async () => {
    const { client } = clientReturning({
      workflow_runs: [
        earlier(8, "failure"),
        earlier(4, "success"),
        earlier(6, "failure"),
        earlier(5, "cancelled"),
        earlier(3, "failure"),
      ],
    });
    await expect(client.countConsecutiveFailures({ ...workflowTarget(), limit: 5 })).resolves.toBe(
      2,
    );
  });

  it("stops counting one past the limit", async () => {
    const { client } = clientReturning({
      workflow_runs: [6, 5, 4, 3].map((number) => earlier(number, "failure")),
    });
    await expect(client.countConsecutiveFailures({ ...workflowTarget(), limit: 2 })).resolves.toBe(
      3,
    );
  });
});

describe("failed jobs", () => {
  it("returns failing jobs with their failing steps", async () => {
    const { client, request } = clientReturning({
      jobs: [
        { name: "lint", conclusion: "success", html_url: null },
        {
          name: "test",
          conclusion: "failure",
          html_url: "https://github.com/acme/app/actions/runs/10/job/1",
          steps: [
            { name: "install", conclusion: "success" },
            { name: "vitest", conclusion: "failure" },
          ],
        },
      ],
    });
    await expect(client.listFailedJobs(workflowTarget())).resolves.toEqual([
      {
        name: "test",
        conclusion: "failure",
        url: "https://github.com/acme/app/actions/runs/10/job/1",
        failed_steps: ["vitest"],
      },
    ]);
    expect(request).toHaveBeenCalledOnce();
  });
});
