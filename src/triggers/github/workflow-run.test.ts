import { generateKeyPairSync } from "node:crypto";
import { Octokit } from "octokit";
import { describe, expect, it, vi } from "vitest";
import type { NormalizedGitHubEvent } from "../../auth/github-events.js";
import { createGitHubAuth } from "../../auth/github.js";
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
        { id: 1, name: "lint", conclusion: "success", html_url: null },
        {
          id: 2,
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
    await expect(client.listFailedJobs({ ...workflowTarget(), logs: false })).resolves.toEqual([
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

describe("failed job logs", () => {
  const failing = (id: number) => ({
    id,
    name: `job-${id}`,
    conclusion: "failure",
    html_url: null,
  });
  const jobs = { jobs: [1, 2, 3, 4].map(failing) };

  it("adds the log of the first three failed jobs, and none for a log GitHub lost", async () => {
    const { client, request } = clientReturning(jobs);
    request.mockImplementation((route: string, parameters: { job_id?: number }) => {
      if (!route.endsWith("/logs")) return Promise.resolve({ data: jobs });
      if (parameters.job_id === 2) {
        return Promise.reject(Object.assign(new Error("Not Found"), { status: 404 }));
      }
      return Promise.resolve({ data: `boom ${parameters.job_id}\n` });
    });

    const failed = await client.listFailedJobs({ ...workflowTarget(), logs: true });

    expect(failed.map((job) => job.log_tail)).toEqual(["boom 1", undefined, "boom 3", undefined]);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("reads no log when no trigger asked", async () => {
    const { client, request } = clientReturning(jobs);
    const failed = await client.listFailedJobs({ ...workflowTarget(), logs: false });
    expect(failed.every((job) => !("log_tail" in job))).toBe(true);
    expect(request).toHaveBeenCalledOnce();
  });
});

const LOG_URL = "https://logs.example.test/job?sig=signed";
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

/** GitHub answers a job log with a redirect to a signed URL on another host. */
function redirectingGitHub(storage: () => Response) {
  const downloads: Request[] = [];
  const request: typeof fetch = async (input, init) => {
    const call = new Request(input, init);
    const url = new URL(call.url);
    if (url.origin !== "https://api.github.com") {
      downloads.push(call);
      return storage();
    }
    if (url.pathname.endsWith("/access_tokens")) {
      const expires_at = new Date(Date.now() + 3_600_000).toISOString();
      return Response.json({ token: "installation-token", expires_at }, { status: 201 });
    }
    if (url.pathname.endsWith("/logs")) {
      return new Response(null, { status: 302, headers: { location: LOG_URL } });
    }
    const job = { id: 1, name: "test", conclusion: "failure", html_url: null };
    return Response.json({ jobs: [job] });
  };
  const auth = createGitHubAuth({ appId: "1", privateKey, fetch: request });
  return { client: createGitHubWorkflowRunClient(auth, request), downloads };
}

describe("job log download", () => {
  const read = (client: ReturnType<typeof createGitHubWorkflowRunClient>) =>
    client.listFailedJobs({ ...workflowTarget(), logs: true });

  it("follows the redirect to another host without the token", async () => {
    const { client, downloads } = redirectingGitHub(() => new Response("##[error]boom"));

    await expect(read(client)).resolves.toMatchObject([{ log_tail: "##[error]boom" }]);

    expect(downloads.map(({ url }) => url)).toEqual([LOG_URL]);
    expect(downloads[0]?.headers.get("authorization")).toBeNull();
  });

  it.each([
    ["storage refuses", () => new Response("denied", { status: 403 })],
    ["storage fails", () => new Response("oops", { status: 500 })],
    [
      "storage redirects again",
      () => new Response(null, { status: 302, headers: { location: "https://else.test/" } }),
    ],
  ])("keeps the job and says the log is missing when %s", async (_name, storage) => {
    const { client } = redirectingGitHub(storage);

    const [job] = await read(client);

    expect(job?.log_tail).toBeUndefined();
    expect(job?.log_missing).toBe("Hub could not read this job's log.");
  });
});
