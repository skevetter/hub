import { z } from "zod";
import type { GitHubAuth } from "../../auth/github.js";
import type { NormalizedGitHubEvent } from "../../auth/github-events.js";
import { reportFailure } from "../../failures/index.js";
import { downloadJobLog, logTail, MAX_LOG_JOBS } from "./job-log.js";
import { isFailedConclusion } from "./workflow-conclusions.js";

/** How many failures in a row on one branch may start a run when the trigger does not say. */
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;

const PAGE_SIZE = 100;
const MAX_JOB_PAGES = 3;

const WorkflowRunSchema = z.object({
  id: z.number(),
  name: z.string(),
  workflow_id: z.number(),
  run_number: z.number(),
  run_attempt: z.number(),
  event: z.string(),
  conclusion: z.string(),
  head_branch: z.string().nullable(),
  head_sha: z.string(),
  html_url: z.string(),
  display_title: z.string().optional(),
  head_repository: z.object({ id: z.number() }).nullable(),
  pull_requests: z.array(z.object({ number: z.number() })).default([]),
});

export const WorkflowRunPayloadSchema = z.object({
  action: z.string(),
  workflow_run: WorkflowRunSchema,
  sender: z.object({ login: z.string() }).optional(),
});

export type GitHubWorkflowRun = z.infer<typeof WorkflowRunSchema>;

export function readWorkflowRun(event: NormalizedGitHubEvent): GitHubWorkflowRun | undefined {
  if (event.type !== "workflow_run") return undefined;
  const parsed = WorkflowRunPayloadSchema.safeParse(event.payload);
  return parsed.success ? parsed.data.workflow_run : undefined;
}

/** A run whose code lives in another repository, which is how a pull request from a fork arrives. */
export function isForkRun(run: GitHubWorkflowRun, repositoryId: number): boolean {
  return run.head_repository?.id !== repositoryId;
}

export interface GitHubFailedJob {
  name: string;
  conclusion: string;
  url: string | null;
  failed_steps: string[];
  /** The end of the job's log, only for a trigger that asks for it. */
  log_tail?: string;
  /** Set instead of `log_tail` when the log was asked for and could not be read. */
  log_missing?: string;
}

interface WorkflowRunTarget {
  installationId: number;
  repo: string;
  repositoryId: number;
  run: GitHubWorkflowRun;
}

export interface GitHubWorkflowRunClient {
  /**
   * Counts this failed run plus the failed runs right before it on the same workflow, branch and
   * event, back to the last success. Stops counting at `limit + 1`.
   */
  countConsecutiveFailures(input: WorkflowRunTarget & { limit: number }): Promise<number>;
  listFailedJobs(input: WorkflowRunTarget & { logs: boolean }): Promise<GitHubFailedJob[]>;
}

const RunListSchema = z.object({
  workflow_runs: z.array(
    z.object({
      run_number: z.number(),
      conclusion: z.string().nullable(),
      head_repository: z.object({ id: z.number() }).nullable().optional(),
    }),
  ),
});

const LOG_MISSING = "Hub could not read this job's log.";

const JobListSchema = z.object({
  jobs: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      conclusion: z.string().nullable(),
      html_url: z.string().nullable(),
      steps: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })).optional(),
    }),
  ),
});

type Auth = Pick<GitHubAuth, "createInstallationOctokit">;

/** `download` fetches job logs from GitHub's signed URLs, without the App's credentials. */
export function createGitHubWorkflowRunClient(
  auth: Auth,
  download: typeof fetch = fetch,
): GitHubWorkflowRunClient {
  return {
    countConsecutiveFailures: (input) => countConsecutiveFailures(auth, input),
    listFailedJobs: (input) => listFailedJobs(auth, download, input),
  };
}

async function countConsecutiveFailures(
  auth: Auth,
  { installationId, repo, repositoryId, run, limit }: WorkflowRunTarget & { limit: number },
): Promise<number> {
  if (run.head_branch === null) return 1;
  const octokit = await auth.createInstallationOctokit(installationId);
  const response = await octokit.request(
    "GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs",
    {
      ...repositoryParameters(repo),
      workflow_id: run.workflow_id,
      branch: run.head_branch,
      event: run.event,
      status: "completed",
      per_page: PAGE_SIZE,
    },
  );
  const source = run.head_repository?.id ?? repositoryId;
  const earlier = RunListSchema.parse(response.data)
    .workflow_runs.filter(
      (candidate) =>
        candidate.run_number < run.run_number &&
        (candidate.head_repository?.id ?? repositoryId) === source,
    )
    .toSorted((left, right) => right.run_number - left.run_number);
  let failures = 1;
  for (const candidate of earlier) {
    if (candidate.conclusion === "success" || failures > limit) break;
    // Canceled and skipped runs say nothing about whether the branch is fixed.
    if (isFailedConclusion(candidate.conclusion)) failures += 1;
  }
  return failures;
}

async function listFailedJobs(
  auth: Auth,
  download: typeof fetch,
  { installationId, repo, run, logs }: WorkflowRunTarget & { logs: boolean },
): Promise<GitHubFailedJob[]> {
  const octokit = await auth.createInstallationOctokit(installationId);
  const failed: FailedJob[] = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
    const response = await octokit.request(
      "GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs",
      {
        ...repositoryParameters(repo),
        run_id: run.id,
        attempt_number: run.run_attempt,
        per_page: PAGE_SIZE,
        page,
      },
    );
    const { jobs } = JobListSchema.parse(response.data);
    failed.push(...jobs.flatMap(failedJob));
    if (jobs.length < PAGE_SIZE) break;
  }
  return Promise.all(
    failed.map(async ({ id, job }, index) => {
      if (!logs || index >= MAX_LOG_JOBS) return job;
      const tail = await readLogTail({ octokit, download }, repo, id);
      if (tail === undefined) job.log_missing = LOG_MISSING;
      else job.log_tail = tail;
      return job;
    }),
  );
}

type Octokit = Awaited<ReturnType<Auth["createInstallationOctokit"]>>;

interface FailedJob {
  id: number;
  job: GitHubFailedJob;
}

/** A log that cannot be read, for any reason, leaves the job without one; the run still starts. */
async function readLogTail(
  { octokit, download }: { octokit: Octokit; download: typeof fetch },
  repo: string,
  jobId: number,
): Promise<string | undefined> {
  try {
    const response = await octokit.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", {
      ...repositoryParameters(repo),
      job_id: jobId,
      // The answer redirects to another host, which must not receive the installation token.
      request: { redirect: "manual" },
    });
    const location = response.headers?.location;
    const data: unknown =
      location === undefined ? response.data : await downloadJobLog(download, location);
    const log = data instanceof ArrayBuffer ? Buffer.from(data).toString("utf8") : data;
    return typeof log === "string" ? logTail(log) || undefined : undefined;
  } catch (error) {
    reportFailure(error, {
      operation: "github.workflow_run.read_log",
      component: "triggers",
      provider: "github",
    });
    return undefined;
  }
}

function failedJob(job: z.infer<typeof JobListSchema>["jobs"][number]): FailedJob[] {
  const { id, name, conclusion, html_url: url, steps = [] } = job;
  if (!isFailedConclusion(conclusion)) return [];
  const failedSteps = steps.filter((step) => isFailedConclusion(step.conclusion));
  const names = failedSteps.map((step) => step.name);
  return [{ id, job: { name, conclusion, url, failed_steps: names } }];
}

/** The App lacks `Actions: read` on this repository. Retrying cannot fix it. */
export function isActionsAccessDenied(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const status: unknown = Reflect.get(error, "status");
  if (status === 404) return true;
  const message: unknown = Reflect.get(error, "message");
  return status === 403 && typeof message === "string" && message.includes("not accessible");
}

function repositoryParameters(fullName: string): { owner: string; repo: string } {
  const [owner = "", repo = ""] = fullName.split("/");
  return { owner, repo };
}
