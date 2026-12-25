import { RequestError } from "octokit";
import type { ProjectConfigurationStore } from "../../configuration/store.js";
import {
  classifyFailure,
  parseRetryAfterMs,
  reportFailure,
  retryAdvice,
  UpstreamFailure,
} from "../../failures/index.js";
import type { JsonValue } from "../../config/compiler.js";
import type {
  TriggerProvider,
  TriggerProviderMatch,
  TriggerProviderReactionState,
} from "../index.js";
import type { GitHubAuth } from "../../auth/github.js";
import {
  agentFailureNotice,
  isExecutionLimitDenial,
  missingBillingUrl,
} from "../failure-notice.js";
import type { Conversation } from "../continuation.js";
import { formatInvocationRejection, type InvocationParseResult } from "../invocation.js";
import { postFailedRunComment, type FailedRunCommentClient } from "./failed-run-comment.js";
import { githubReplyTarget } from "./reply.js";
import { billingNoticeSince, executionLimitNoticeMarker } from "./billing-notice.js";
import { matchGitHubInvocations } from "./match.js";
import {
  readReview,
  readReviewComment,
  type GitHubReviewCommentData,
  type GitHubReviewData,
} from "./review.js";
import type { CompiledTriggerConfig } from "../../config/index.js";
import {
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  isActionsAccessDenied,
  readWorkflowRun,
  type GitHubFailedJob,
  type GitHubWorkflowRun,
  type GitHubWorkflowRunClient,
  isForkRun,
} from "./workflow-run.js";
import { isFailedConclusion } from "./workflow-conclusions.js";
import {
  IssueCommentPayloadSchema,
  IssuesPayloadSchema,
  NormalizedGitHubEventSchema,
  PullRequestPayloadSchema,
  PullRequestReviewCommentPayloadSchema,
} from "../../auth/github-events.js";
import type { NormalizedGitHubEvent } from "../../auth/github-events.js";
import { classifyGitHubEvent, GITHUB_RECEIVED_EVENT_NAMES } from "./classification.js";

export interface GitHubReactionClient {
  /** Returns null when the installation or reaction target is unavailable (GitHub 404 or 410). */
  createReaction(input: {
    installationId: number;
    repo: string;
    subject: GitHubReactionSubject;
    content: GitHubReactionContent;
  }): Promise<GitHubCreatedReaction | null>;
  deleteReaction(input: {
    installationId: number;
    repo: string;
    subject: GitHubReactionSubject;
    reactionId: number;
  }): Promise<void>;
}

export interface GitHubCreatedReaction {
  id: number;
}

export type GitHubReactionContent =
  | "+1"
  | "-1"
  | "laugh"
  | "confused"
  | "heart"
  | "hooray"
  | "eyes";

export interface GitHubMergeData {
  github: {
    delivery_id: string;
    event_name: string;
    repository: { full_name: string };
    received_at: string;
    item: GitHubContextItem | null;
    pull_request: { draft: boolean | null; head_sha: string | null } | null;
    workflow_run?: GitHubWorkflowRunData;
    review?: GitHubReviewData;
    review_comment?: GitHubReviewCommentData;
  };
}

interface GitHubWorkflowRunData {
  id: number;
  name: string;
  attempt: number;
  event: string;
  conclusion: string;
  branch: string | null;
  head_sha: string;
  url: string;
  consecutive_failures: number;
  failed_jobs: GitHubFailedJob[];
  /** The run's code is in another repository, as with a pull request from a fork. */
  fork: boolean;
}

interface GitHubContextItem {
  type: "issue" | "pull_request";
  number: number | null;
  title: string | null;
  body: string | null;
  url: string | null;
  author: { login: string } | null;
}

export function createGitHubReactionClient(
  auth: Pick<GitHubAuth, "createInstallationOctokit">,
): GitHubReactionClient {
  return {
    async createReaction(input) {
      try {
        const options = { ...reactionRequestOptions(input.repo), content: input.content };
        const octokit = await auth.createInstallationOctokit(input.installationId);
        if (input.subject.kind === "item") {
          const response = await octokit.request(
            "POST /repos/{owner}/{repo}/issues/{issue_number}/reactions",
            { ...options, issue_number: input.subject.issueNumber },
          );
          return { id: response.data.id };
        }
        if (input.subject.kind === "issue_comment") {
          const response = await octokit.request(
            "POST /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions",
            { ...options, comment_id: input.subject.commentId },
          );
          return { id: response.data.id };
        }
        const response = await octokit.request(
          "POST /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions",
          { ...options, comment_id: input.subject.commentId },
        );
        return { id: response.data.id };
      } catch (error) {
        // 404 can mean lost access and 410 means the target is gone.
        // A cosmetic reaction cannot be delivered there; settle it without retrying.
        if (isUnavailableReactionTarget(error)) return null;
        throw withReactionRetryAdvice(error);
      }
    },
    deleteReaction: (input) => deleteGitHubReaction(auth, input),
  };
}

async function deleteGitHubReaction(
  auth: Pick<GitHubAuth, "createInstallationOctokit">,
  input: Parameters<GitHubReactionClient["deleteReaction"]>[0],
): Promise<void> {
  try {
    const options = { ...reactionRequestOptions(input.repo), reaction_id: input.reactionId };
    const octokit = await auth.createInstallationOctokit(input.installationId);
    if (input.subject.kind === "item") {
      await octokit.request(
        "DELETE /repos/{owner}/{repo}/issues/{issue_number}/reactions/{reaction_id}",
        { ...options, issue_number: input.subject.issueNumber },
      );
    } else if (input.subject.kind === "issue_comment") {
      await octokit.request(
        "DELETE /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions/{reaction_id}",
        { ...options, comment_id: input.subject.commentId },
      );
    } else {
      await octokit.request(
        "DELETE /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions/{reaction_id}",
        { ...options, comment_id: input.subject.commentId },
      );
    }
  } catch (error) {
    if (isUnavailableReactionTarget(error)) return;
    throw withReactionRetryAdvice(error);
  }
}

function reactionRequestOptions(fullName: string) {
  const [owner, repo] = splitRepo(fullName);
  return { owner, repo };
}

function isUnavailableReactionTarget(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const status: unknown = Reflect.get(error, "status");
  return status === 404 || status === 410;
}

function withReactionRetryAdvice(error: unknown): unknown {
  if (!(error instanceof RequestError)) return error;
  const headers = error.response?.headers ?? {};
  const nowMs = Date.now();
  const waitMs = parseRetryAfterMs(headers["retry-after"], nowMs);
  if (error.status === 429 || isRateLimited403(error, waitMs, headers)) {
    const delay = waitMs ?? rateLimitResetDelay(headers["x-ratelimit-reset"], nowMs);
    return new UpstreamFailure("GitHub API rate limited", "rateLimited", {
      cause: error,
      ...(delay === undefined ? {} : { retryAfterMs: delay }),
    });
  }
  if (waitMs === undefined || !retryAdvice(error).retryable) return error;
  return new UpstreamFailure("GitHub API request failed", classifyFailure(error), {
    cause: error,
    retryAfterMs: waitMs,
  });
}

function isRateLimited403(
  error: RequestError,
  waitMs: number | undefined,
  headers: Record<string, unknown>,
): boolean {
  if (error.status !== 403 || headers["x-github-sso"] !== undefined) return false;
  if (
    /\b(?:sso|saml|permissions?|access denied|not accessible|not authorized|must have)\b/iu.test(
      error.message,
    )
  ) {
    return false;
  }
  return (
    waitMs !== undefined ||
    headers["x-ratelimit-remaining"] === "0" ||
    /\bsecondary rate\b/iu.test(error.message)
  );
}

function rateLimitResetDelay(value: unknown, nowMs: number): number | undefined {
  const waitMs = Number(value) * 1_000 - nowMs;
  return Number.isFinite(waitMs) && waitMs > 0 ? waitMs : undefined;
}

export type GitHubReactionSubject =
  | { kind: "item"; issueNumber: number }
  | { kind: "issue_comment"; commentId: number }
  | { kind: "pull_request_review_comment"; commentId: number };

export interface GitHubTriggerContext {
  provider: "github";
  organizationId: string;
  target: { installationId: number; repository: string };
  event: GitHubMergeData;
  reactionSubject: GitHubReactionSubject | null;
  /** The trigger asked for a comment with the agent's words when a run fails. */
  reportOnFailure?: true;
}

interface GitHubReactionState {
  readonly [key: string]: JsonValue;
  readonly reactionId: number;
}

interface GitHubTriggerProviderOptions {
  configurationStoreForProject: (projectId: string) => ProjectConfigurationStore;
  reactions: GitHubReactionClient;
  comments?: FailedRunCommentClient;
  billingUrlForOrganization?: (organizationId: string) => Promise<string>;
  workflowRuns?: GitHubWorkflowRunClient;
  /** Lets review triggers ignore the Hub's own replies. */
  appSlug?: string;
}

export function createGitHubTriggerProvider(
  options: GitHubTriggerProviderOptions,
): TriggerProvider<"github", GitHubTriggerContext> {
  return {
    name: "github",
    eventNames: GITHUB_RECEIVED_EVENT_NAMES,
    async match(externalTrigger) {
      return matchTrigger(options, externalTrigger);
    },
    async materializeContext(launch) {
      return launch.triggerContext.event;
    },
    async onDispatchAccepted(triggerContext, _outputContext, reactionState) {
      if (triggerContext.reactionSubject === null) return null;
      if (githubReactionId(reactionState) !== undefined) return reactionState;
      const reaction = await options.reactions.createReaction({
        installationId: triggerContext.target.installationId,
        repo: triggerContext.target.repository,
        subject: triggerContext.reactionSubject,
        content: "eyes",
      });
      return reaction === null ? null : ({ reactionId: reaction.id } satisfies GitHubReactionState);
    },
    async onAgentExecutionCompleted(triggerContext, _outputContext, _result, reactionState) {
      return reactToLifecycle(options.reactions, triggerContext, "+1", reactionState);
    },
    async onWorkflowRunCanceled(triggerContext, reactionState) {
      await deletePreviousReaction(
        options.reactions,
        triggerContext,
        githubReactionId(reactionState),
      );
      return null;
    },
    async onAgentExecutionFailed(triggerContext, _outputContext, reason, reactionState) {
      const issueNumber = isExecutionLimitDenial(reason)
        ? triggerContext.event.github.item?.number
        : undefined;
      if (issueNumber == null) {
        return reactToLifecycle(options.reactions, triggerContext, "-1", reactionState);
      }
      await postExecutionLimitNotice(
        options,
        triggerContext,
        { reason, issueNumber },
        reactionState,
      );
      return null;
    },
    async onFailedRunReport(triggerContext, failed) {
      await reportFailedRun(options, triggerContext, failed);
    },
    async onMachineTerminated(triggerContext, _reason, reactionState) {
      return reactToLifecycle(options.reactions, triggerContext, "-1", reactionState);
    },
  };
}

async function matchTrigger(
  options: GitHubTriggerProviderOptions,
  externalTrigger: Parameters<TriggerProvider["match"]>[0],
) {
  const event = NormalizedGitHubEventSchema.parse(externalTrigger.payload);
  const stored = await options
    .configurationStoreForProject(externalTrigger.projectId)
    .getRevision(externalTrigger.configurationRevisionId);
  if (stored === undefined) return "configuration_unavailable";
  const matches = matchGitHubInvocations(
    stored.configuration,
    event,
    externalTrigger,
    options.appSlug,
  );
  if (typeof matches === "string") return matches;
  const { preview, unfiltered } = externalTrigger;
  const guard = { event, triggers: stored.configuration.triggers, preview, unfiltered };
  const guarded = await guardWorkflowRun(options, guard, matches);
  if (typeof guarded === "string") return guarded;
  return guarded.matches.map(
    ({ triggerName, invocation }): TriggerProviderMatch<GitHubTriggerContext> => {
      const data = buildGitHubMergeData(event);
      const workflowRun = guarded.workflowRun;
      if (workflowRun !== undefined) {
        data.github.workflow_run = wantsLogs(stored.configuration.triggers, triggerName)
          ? workflowRun
          : withoutLogs(workflowRun);
      }
      const triggerContext: GitHubTriggerContext = {
        provider: "github",
        organizationId: externalTrigger.organizationId,
        target: { installationId: event.installationId, repository: event.repo },
        event: data,
        reactionSubject: reactionSubjectForEvent(event),
        ...(wantsFailureReport(stored.configuration.triggers, triggerName)
          ? { reportOnFailure: true as const }
          : {}),
      };
      const match = {
        conversation: githubConversation(event),
        triggerName,
        triggerContext,
        outputContext: triggerContext,
        configurationRevisionId: stored.revision.id,
        hubConfig: stored.configuration,
      };
      if (invocation.status === "accepted") return Object.assign(match, { invocation });
      return Object.assign(match, { invocation });
    },
  );
}

/**
 * Stops an agent whose own push keeps failing CI from starting itself forever, and reads the
 * failing jobs for the run's context. Other events pass straight through.
 */
async function guardWorkflowRun<
  Match extends { triggerName: string; invocation: InvocationParseResult },
>(
  options: GitHubTriggerProviderOptions,
  {
    event,
    triggers,
    preview,
    unfiltered,
  }: {
    event: NormalizedGitHubEvent;
    triggers: readonly CompiledTriggerConfig[];
    preview?: true | undefined;
    unfiltered?: true | undefined;
  },
  matches: readonly Match[],
) {
  const run = readWorkflowRun(event);
  if (run === undefined || preview === true) return { matches, workflowRun: undefined };
  const client = options.workflowRuns;
  if (client === undefined) throw new Error("GitHub workflow run client unavailable");
  const target = {
    installationId: event.installationId,
    repo: event.repo,
    repositoryId: event.repositoryId,
    run,
  };
  const limitFor = ({ triggerName }: Match) =>
    triggers.find((trigger) => trigger.name === triggerName)?.filters?.max_consecutive_failures ??
    DEFAULT_MAX_CONSECUTIVE_FAILURES;
  try {
    const failures = isFailedConclusion(run.conclusion)
      ? await client.countConsecutiveFailures({
          ...target,
          limit: Math.max(...matches.map(limitFor)),
        })
      : 0;
    const within = (match: Match) => unfiltered === true || failures <= limitFor(match);
    const allowed = matches.filter(within);
    const logs = allowed.some(({ triggerName }) => wantsLogs(triggers, triggerName));
    const failedJobs = allowed.length > 0 ? await client.listFailedJobs({ ...target, logs }) : [];
    return {
      // A match over its limit still becomes a run, a rejected one, so activity says why.
      matches: matches.map((match) =>
        within(match) ? match : overFailureLimit(match, limitFor(match)),
      ),
      workflowRun: workflowRunData(run, event.repositoryId, failures, failedJobs),
    };
  } catch (error) {
    if (!isActionsAccessDenied(error)) throw error;
    reportFailure(error, {
      operation: "github.workflow_run.read",
      component: "triggers",
      provider: "github",
    });
    return "configuration_unavailable" as const;
  }
}

function wantsFailureReport(
  triggers: readonly CompiledTriggerConfig[],
  triggerName: string,
): boolean {
  return (
    triggers.find((trigger) => trigger.name === triggerName)?.filters?.report_on_failure === true
  );
}

async function reportFailedRun(
  options: GitHubTriggerProviderOptions,
  triggerContext: GitHubTriggerContext,
  failed: { triggerRunId: string; reason: string; report: string },
): Promise<void> {
  if (triggerContext.reportOnFailure !== true) return;
  const target = githubReplyTarget(triggerContext);
  if (target === null) return;
  if (options.comments === undefined) throw new Error("GitHub comment client unavailable");
  await postFailedRunComment(options.comments, {
    installationId: triggerContext.target.installationId,
    repository: triggerContext.target.repository,
    target,
    ...failed,
  });
}

function wantsLogs(triggers: readonly CompiledTriggerConfig[], triggerName: string): boolean {
  return (
    triggers.find((trigger) => trigger.name === triggerName)?.filters?.include_failed_logs === true
  );
}

/** A trigger that did not ask for logs gets none, though another trigger on the event did. */
function withoutLogs(run: GitHubWorkflowRunData): GitHubWorkflowRunData {
  return {
    ...run,
    failed_jobs: run.failed_jobs.map(({ log_tail: _log, log_missing: _missing, ...job }) => job),
  };
}

function overFailureLimit<Match extends { invocation: InvocationParseResult }>(
  match: Match,
  limit: number,
): Match {
  const rejection = { code: "consecutive_failures", limit } as const;
  const { prompt, inputs } = match.invocation;
  const reason = formatInvocationRejection(rejection);
  return {
    ...match,
    invocation: { status: "rejected", prompt, inputs, reason, rejection },
  };
}

function workflowRunData(
  run: GitHubWorkflowRun,
  repositoryId: number,
  failures: number,
  failedJobs: GitHubFailedJob[],
): GitHubWorkflowRunData {
  return {
    id: run.id,
    name: run.name,
    attempt: run.run_attempt,
    event: run.event,
    conclusion: run.conclusion,
    branch: run.head_branch,
    head_sha: run.head_sha,
    url: run.html_url,
    consecutive_failures: failures,
    failed_jobs: failedJobs,
    fork: isForkRun(run, repositoryId),
  };
}

async function postExecutionLimitNotice(
  options: GitHubTriggerProviderOptions,
  triggerContext: GitHubTriggerContext,
  { reason, issueNumber }: { reason: string; issueNumber: number },
  reactionState: TriggerProviderReactionState | undefined,
): Promise<void> {
  if (options.comments === undefined) throw new Error("GitHub comment client unavailable");
  const [owner, repo] = splitRepo(triggerContext.target.repository);
  await deletePreviousReaction(options.reactions, triggerContext, githubReactionId(reactionState));
  const { delivery_id, received_at } = triggerContext.event.github;
  const marker = executionLimitNoticeMarker(delivery_id, issueNumber);
  const since = billingNoticeSince(received_at);
  const target = { installationId: triggerContext.target.installationId, owner, repo, issueNumber };
  const existing = await options.comments.findIssueCommentByMarker({
    ...target,
    marker,
    ...(since === undefined ? {} : { since }),
  });
  if (existing !== undefined) return;

  const notice = await agentFailureNotice(
    reason,
    triggerContext.organizationId,
    options.billingUrlForOrganization ?? missingBillingUrl,
  );
  await options.comments.createIssueComment({ ...target, body: `${notice}\n\n${marker}` });
}

function buildGitHubMergeData(event: NormalizedGitHubEvent): GitHubMergeData {
  const classified = classifyGitHubEvent(event);
  const review = readReview(event);
  const reviewComment = readReviewComment(event);
  return {
    github: {
      delivery_id: event.id,
      event_name: event.type,
      repository: { full_name: event.repo },
      received_at: event.createdAt,
      item: classified.item,
      pull_request:
        classified.pullRequest === null
          ? null
          : {
              draft: classified.pullRequest.draft,
              head_sha: classified.pullRequest.headSha,
            },
      ...(review === undefined ? {} : { review }),
      ...(reviewComment === undefined ? {} : { review_comment: reviewComment }),
    },
  };
}

async function reactToLifecycle(
  reactions: GitHubReactionClient,
  triggerContext: GitHubTriggerContext,
  content: GitHubReactionContent,
  reactionState?: TriggerProviderReactionState,
): Promise<GitHubReactionState | null> {
  if (triggerContext.reactionSubject === null) {
    return null;
  }

  await deletePreviousReaction(reactions, triggerContext, githubReactionId(reactionState));

  const reaction = await reactions.createReaction({
    installationId: triggerContext.target.installationId,
    repo: triggerContext.target.repository,
    subject: triggerContext.reactionSubject,
    content,
  });
  return reaction === null ? null : ({ reactionId: reaction.id } satisfies GitHubReactionState);
}

async function deletePreviousReaction(
  reactions: GitHubReactionClient,
  triggerContext: GitHubTriggerContext,
  reactionId: number | undefined,
): Promise<void> {
  if (triggerContext.reactionSubject === null || reactionId === undefined) {
    return;
  }

  await reactions.deleteReaction({
    installationId: triggerContext.target.installationId,
    repo: triggerContext.target.repository,
    subject: triggerContext.reactionSubject,
    reactionId,
  });
}

function githubReactionId(state: TriggerProviderReactionState | undefined): number | undefined {
  if (typeof state !== "object" || state === null || Array.isArray(state)) return undefined;
  const reactionId = state["reactionId"];
  return typeof reactionId === "number" && Number.isSafeInteger(reactionId)
    ? reactionId
    : undefined;
}

function reactionSubjectForEvent(event: NormalizedGitHubEvent): GitHubReactionSubject | null {
  if (event.type === "issues") {
    const payload = IssuesPayloadSchema.parse(event.payload);
    return payload.issue?.number === undefined
      ? null
      : { kind: "item", issueNumber: payload.issue.number };
  }

  if (event.type === "pull_request") {
    const payload = PullRequestPayloadSchema.parse(event.payload);
    return payload.pull_request?.number === undefined
      ? null
      : { kind: "item", issueNumber: payload.pull_request.number };
  }

  return commentReactionSubject(event);
}

function commentReactionSubject(event: NormalizedGitHubEvent): GitHubReactionSubject | null {
  if (event.type === "issue_comment") {
    const payload = IssueCommentPayloadSchema.parse(event.payload);
    return payload.comment?.id === undefined
      ? null
      : { kind: "issue_comment", commentId: payload.comment.id };
  }

  if (event.type === "pull_request_review_comment") {
    const payload = PullRequestReviewCommentPayloadSchema.parse(event.payload);
    return payload.comment?.id === undefined
      ? null
      : { kind: "pull_request_review_comment", commentId: payload.comment.id };
  }

  return null;
}

function splitRepo(fullName: string): [owner: string, repo: string] {
  const [owner, repo] = fullName.split("/");

  if (owner === undefined || repo === undefined || owner.length === 0 || repo.length === 0) {
    throw new Error(`invalid GitHub repo full name: ${fullName}`);
  }

  return [owner, repo];
}

function githubConversation(event: NormalizedGitHubEvent): Conversation | null {
  // A workflow run names its pull request differently; classification already reads it.
  const item =
    event.type === "workflow_run"
      ? classifyGitHubEvent(event).item
      : (event.payload["pull_request"] ?? event.payload["issue"]);
  if (typeof item !== "object" || item === null) return null;
  const number: unknown = Reflect.get(item, "number");
  if (typeof number !== "number") return null;
  const url: unknown = Reflect.get(item, event.type === "workflow_run" ? "url" : "html_url");
  return {
    key: JSON.stringify(["github", event.repositoryId, number]),
    label: `${event.repo}#${String(number)}`,
    ...(typeof url === "string" ? { url } : {}),
  };
}
