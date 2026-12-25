import { z } from "zod";
import type { CompiledWaitStep } from "../config/compiler.js";
import { isTransientDatabaseError } from "../db/errors.js";
import type { Database, WorkflowStepRunRecord } from "../db/types.js";
import { renderExpressionTemplate, type ExpressionContext } from "./expression.js";
import { OutboundRequestRefused, type OutboundResponse, type SendRequest } from "./http-request.js";
import type { RequestCredentials, RequestToken } from "./request-credentials.js";
import {
  CHECKS_UNAVAILABLE_REASON,
  type CheckRun,
  type GitHubChecksResult,
  type WaitingChecks,
} from "./wait-output.js";
import { ConnectionNotReadyError } from "../providers/request-credentials.js";

export type GitHubChecksWait = Extract<CompiledWaitStep["wait"], { type: "github_checks" }>;

/** When the first read is made, after the step starts. */
export const FIRST_READ_MS = 10_000;
/** How long a commit may show no workflow run before the step ends with `none`. */
const NO_RUNS_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const READ_TIMEOUT_MS = 15_000;
const MAX_ACTIVE_READS = 10;
const CAP_RETRY_MS = 5_000;
const ACTIVE_RETRY_MS = 1_000;
/** A page of 100 runs is far longer than what a request step keeps. */
const MAX_LIST_BYTES = 4 * 1024 * 1024;
const PAGE_SIZE = 100;
const PASSING = new Set(["success", "skipped", "neutral"]);
const SHA = /^[0-9a-f]{40}$/iu;
const REPOSITORY = /^[\w.-]+\/[\w.-]+$/u;

const RunsSchema = z.object({
  total_count: z.number(),
  workflow_runs: z.array(
    z.object({
      id: z.number(),
      workflow_id: z.number(),
      name: z.string().nullish(),
      event: z.string(),
      status: z.string().nullable(),
      conclusion: z.string().nullable(),
      html_url: z.string(),
      run_attempt: z.number().optional(),
      created_at: z.string(),
    }),
  ),
});
type ListedRun = z.infer<typeof RunsSchema>["workflow_runs"][number];

/** An answer that another read will not change. */
class ChecksUnavailable extends Error {}
/** An answer that may be different next time. */
class ReadAgain extends Error {}

export interface GitHubChecksOptions {
  database: Database;
  send: SendRequest;
  credentials: RequestCredentials | undefined;
  now: () => Date;
  report: (error: unknown, operation: string, diagnostic?: Record<string, unknown>) => void;
}

export interface ChecksRead {
  projectId: string;
  wait: GitHubChecksWait;
  stepRun: WorkflowStepRunRecord;
  waiting: WaitingChecks;
}

/** The state a started step stores. Throws when `repo` or `ref` cannot name a commit. */
export function waitingChecks(
  wait: GitHubChecksWait,
  context: ExpressionContext,
  startedAt: Date,
): WaitingChecks {
  const repo = renderExpressionTemplate(wait.repo, context).trim();
  const ref = renderExpressionTemplate(wait.ref, context).trim();
  if (!isRepository(repo)) throw new Error("wait.github_checks.repo must be owner/name.");
  if (!isRef(ref)) throw new Error("wait.github_checks.ref must be a commit SHA or a branch name.");
  return {
    wait: "github_checks",
    repo,
    ref,
    startedAt: startedAt.toISOString(),
  };
}

export function isRepository(repo: string): boolean {
  return REPOSITORY.test(repo) && repo.split("/").every((part) => part !== "." && part !== "..");
}

/** Git allows no `..` in a ref, and in a URL it would change which endpoint is read. */
function isRef(ref: string): boolean {
  return ref !== "" && !/[\s?#\\]|\.\.|^\/|\/$|\/\/|(^|\/)\.($|\/)/u.test(ref);
}

/** How long until the next read, doubling while reads keep failing. */
export function nextReadMs(pollMs: number, errorCount = 0): number {
  return Math.max(pollMs, Math.min(MAX_BACKOFF_MS, pollMs * 2 ** errorCount));
}

/**
 * Reads GitHub for the CI wait steps, each read in a task of its own so a slow answer does not hold
 * up other runs. A read changes nothing, so unlike a request step one that a restart cut off is
 * simply made again at the step's next wakeup, which is released before the read starts.
 */
export class GitHubChecksReader {
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void> }>();

  constructor(private readonly options: GitHubChecksOptions) {}

  /** Reads now unless this run is already being read, and says when to wake the step again. */
  read(input: ChecksRead): number {
    const runId = input.stepRun.triggerRunId;
    if (this.active.has(runId)) return ACTIVE_RETRY_MS;
    if (this.active.size >= MAX_ACTIVE_READS) return CAP_RETRY_MS;
    const controller = new AbortController();
    const done = this.readAndStore(input, controller.signal)
      .catch((error: unknown) =>
        this.options.report(error, "workflow.wait.checks", {
          triggerRunId: runId,
        }),
      )
      .finally(() => this.active.delete(runId));
    this.active.set(runId, { controller, done });
    return nextReadMs(input.wait.pollMs, input.waiting.errorCount);
  }

  async settled(): Promise<void> {
    await Promise.all([...this.active.values()].map(({ done }) => done));
  }

  async stopRun(triggerRunId: string): Promise<void> {
    const active = this.active.get(triggerRunId);
    if (active === undefined) return;
    active.controller.abort();
    await active.done;
  }

  async stop(): Promise<void> {
    for (const { controller } of this.active.values()) controller.abort();
    await this.settled();
  }

  private async readAndStore(input: ChecksRead, stopped: AbortSignal): Promise<void> {
    const { database } = this.options;
    const { stepRun } = input;
    const waiting: WaitingChecks = { ...input.waiting };
    delete waiting.errorCount;
    try {
      const result = await this.check(input, waiting, stopped);
      if (stopped.aborted) return;
      await database.updateWorkflowScriptStep(stepRun.id, {
        ...(result === undefined
          ? { status: "running", output: waiting }
          : { status: "succeeded", output: result }),
        at: this.options.now(),
      });
    } catch (error) {
      if (stopped.aborted) return;
      if (error instanceof ChecksUnavailable) {
        await database.updateWorkflowScriptStep(stepRun.id, {
          status: "failed",
          output: waiting,
          failureReason: `${CHECKS_UNAVAILABLE_REASON}: ${error.message}`,
          at: this.options.now(),
        });
        return;
      }
      if (!(error instanceof ReadAgain)) throw error;
      await database.updateWorkflowScriptStep(stepRun.id, {
        status: "running",
        output: { ...waiting, errorCount: (input.waiting.errorCount ?? 0) + 1 },
        at: this.options.now(),
      });
    }
  }

  /** One read. Fills `waiting` with what it saw, and returns the result once CI has one. */
  private async check(
    input: ChecksRead,
    waiting: WaitingChecks,
    stopped: AbortSignal,
  ): Promise<GitHubChecksResult | undefined> {
    const signal = AbortSignal.any([stopped, AbortSignal.timeout(READ_TIMEOUT_MS)]);
    const listed = await this.withToken(input, async (get) => {
      waiting.sha ??= SHA.test(waiting.ref)
        ? waiting.ref.toLowerCase()
        : await resolveCommit(get, waiting.repo, waiting.ref, signal);
      return listRuns(get, waiting.repo, waiting.sha, signal);
    });
    const { sha } = waiting;
    if (sha === undefined) return undefined;
    const kept = latestRuns(listed, input.wait.workflows);
    waiting.runs = kept.map((run) => ({
      name: run.name ?? "Workflow",
      conclusion: run.status === "completed" ? (run.conclusion ?? "neutral") : null,
      url: run.html_url,
    }));
    if (kept.length === 0) {
      const waited = this.options.now().getTime() - Date.parse(waiting.startedAt);
      return waited < NO_RUNS_MS ? undefined : checksResult(sha, []);
    }
    return kept.every((run) => run.status === "completed")
      ? checksResult(sha, waiting.runs)
      : undefined;
  }

  /** Mints the connection's token for one read and ends it afterward, as a request step does. */
  private async withToken<T>(
    { projectId, wait, waiting }: ChecksRead,
    read: (get: Get) => Promise<T>,
  ): Promise<T> {
    const { credentials, send, report } = this.options;
    if (credentials === undefined) throw new ChecksUnavailable("this Hub cannot use connections");
    const url = new URL(`https://api.github.com/repos/${waiting.repo}/actions/runs`);
    let issued: RequestToken;
    try {
      issued = await credentials.token(projectId, wait.connection, "token", {
        method: "GET",
        url,
        body: undefined,
      });
    } catch (error) {
      throw credentialError(error, waiting.errorCount);
    }
    const get: Get = async (path, request) => {
      try {
        return await send({
          method: "GET",
          url: new URL(`https://api.github.com/repos/${path}`),
          headers: {
            accept: request.accept,
            authorization: `Bearer ${issued.token}`,
            "x-github-api-version": "2022-11-28",
          },
          signal: request.signal,
          maxResponseBytes: MAX_LIST_BYTES,
        });
      } catch (error) {
        if (error instanceof OutboundRequestRefused) throw new ChecksUnavailable(error.message);
        throw new ReadAgain("GitHub could not be reached", { cause: error });
      }
    };
    try {
      return await read(get);
    } finally {
      await issued
        .release?.()
        .catch((error: unknown) => report(error, "workflow.wait.revoke", { projectId }));
    }
  }
}

type Get = (
  path: string,
  request: { accept: string; signal: AbortSignal },
) => Promise<OutboundResponse>;

/** How many reads in a row may find the provider not set up before the wait gives up. */
const NOT_READY_READS = 10;

/** A GitHub or database outage is worth another read; a missing connection is not. */
function credentialError(error: unknown, errorCount = 0): Error {
  if (error instanceof ConnectionNotReadyError && errorCount < NOT_READY_READS) {
    return new ReadAgain(error.message);
  }
  if (isTransientDatabaseError(error)) return new ReadAgain("the database is unavailable");
  const status = z.object({ status: z.number() }).safeParse(error).data?.status;
  if (status !== undefined && (status === 429 || status >= 500)) {
    return new ReadAgain("GitHub could not issue a token");
  }
  return new ChecksUnavailable(error instanceof Error ? error.message : "no token");
}

async function resolveCommit(
  get: Get,
  repo: string,
  ref: string,
  signal: AbortSignal,
): Promise<string> {
  const path = ref.split("/").map(encodeURIComponent).join("/");
  // This media type answers with the SHA alone, not the commit and its whole diff.
  const response = await get(`${repo}/commits/${path}`, {
    accept: "application/vnd.github.sha",
    signal,
  });
  expectOk(response, `${ref} in ${repo}`);
  const sha = response.body.trim();
  if (!SHA.test(sha)) throw new ReadAgain("GitHub did not answer with a commit");
  return sha;
}

async function listRuns(
  get: Get,
  repo: string,
  sha: string,
  signal: AbortSignal,
): Promise<ListedRun[]> {
  const response = await get(
    `${repo}/actions/runs?head_sha=${sha}&per_page=${String(PAGE_SIZE)}&exclude_pull_requests=true`,
    { accept: "application/vnd.github+json", signal },
  );
  expectOk(response, repo);
  if (response.truncated) throw new ChecksUnavailable("the list of workflow runs is too long");
  let listed: z.infer<typeof RunsSchema>;
  try {
    listed = RunsSchema.parse(JSON.parse(response.body));
  } catch (error) {
    throw new ReadAgain("GitHub's list of runs could not be read", {
      cause: error,
    });
  }
  // A result from part of the list could call a failed commit green.
  if (listed.total_count > PAGE_SIZE) {
    throw new ChecksUnavailable(`the commit has more than ${String(PAGE_SIZE)} workflow runs`);
  }
  return listed.workflow_runs;
}

function expectOk(response: OutboundResponse, subject: string): void {
  const { status } = response;
  if (status >= 200 && status < 300) return;
  // GitHub also answers 403 when a rate limit is reached.
  const limited = status === 429 || (status === 403 && /rate limit/iu.test(response.body));
  if (limited || status >= 500) throw new ReadAgain(`GitHub answered ${String(status)}`);
  throw new ChecksUnavailable(
    `GitHub answered ${String(status)} for ${subject}. Check that it exists and that the GitHub App can reach the repository with Actions: Read-only and Contents: Read-only.`,
  );
}

/**
 * The newest run of each workflow and event. Two events on one commit stay apart, so a passing
 * pull request run cannot hide a failed push run of the same workflow.
 */
function latestRuns(runs: readonly ListedRun[], workflows: readonly string[] | undefined) {
  const latest = new Map<string, ListedRun>();
  for (const run of runs) {
    if (workflows !== undefined && !workflows.includes(run.name ?? "")) continue;
    const key = `${String(run.workflow_id)} ${run.event}`;
    const current = latest.get(key);
    if (current === undefined || isLater(run, current)) latest.set(key, run);
  }
  return [...latest.values()].toSorted((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
}

function isLater(run: ListedRun, other: ListedRun): boolean {
  const attempts = (run.run_attempt ?? 1) - (other.run_attempt ?? 1);
  if (attempts !== 0) return attempts > 0;
  const age = Date.parse(run.created_at) - Date.parse(other.created_at);
  return age === 0 ? run.id > other.id : age > 0;
}

function checksResult(sha: string, runs: readonly CheckRun[]): GitHubChecksResult {
  const failing = runs.filter((run) => !PASSING.has(run.conclusion ?? ""));
  let conclusion: GitHubChecksResult["conclusion"] = "none";
  if (runs.length > 0) conclusion = failing.length === 0 ? "success" : "failure";
  return {
    conclusion,
    sha,
    runs: [...runs],
    failed: [...new Set(failing.map((run) => run.name))].join(", "),
  };
}
