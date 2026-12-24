import {
  IssueCommentPayloadSchema,
  IssuesPayloadSchema,
  PullRequestPayloadSchema,
  PullRequestReviewCommentPayloadSchema,
  PullRequestReviewPayloadSchema,
} from "../../auth/github-events.js";
import type { NormalizedGitHubEvent } from "../../auth/github-events.js";
import { WorkflowRunPayloadSchema } from "./workflow-run.js";

export const GITHUB_SEMANTIC_TRIGGER_EVENT_NAMES = [
  "github.issue_created",
  "github.pull_request_created",
  "github.pull_request_ready_for_review",
  "github.pull_request_synchronized",
  "github.issue_comment_created",
  "github.pull_request_comment_created",
  "github.issue_label_added",
  "github.pull_request_label_added",
  "github.workflow_run_completed",
  "github.pull_request_review_submitted",
  "github.pull_request_review_comment_created",
] as const;

export type GitHubSemanticEvent = (typeof GITHUB_SEMANTIC_TRIGGER_EVENT_NAMES)[number];

export const GITHUB_TRIGGER_SOURCE_NAMES = [
  "github.issue_comment",
  "github.issues",
  "github.pull_request",
  "github.pull_request_review",
  "github.pull_request_review_comment",
  "github.push",
] as const;

/**
 * The webhook sources a GitHub provider takes. Workflow runs arrive under their raw name but are
 * only offered to triggers as the semantic event, so they are not a trigger source name.
 */
export const GITHUB_RECEIVED_EVENT_NAMES = [
  ...GITHUB_TRIGGER_SOURCE_NAMES,
  "github.workflow_run",
] as const;

export interface GitHubClassifiedEvent {
  readonly semanticEvent: GitHubSemanticEvent | undefined;
  readonly pullRequest: { readonly draft: boolean | null; readonly headSha: string | null } | null;
  readonly actor: string;
  readonly text: string;
  readonly labels: readonly string[];
  readonly changedLabel: string | undefined;
  readonly item: GitHubClassifiedItem | null;
}

export interface GitHubClassifiedItem {
  readonly type: "issue" | "pull_request";
  readonly number: number | null;
  readonly title: string | null;
  readonly body: string | null;
  readonly url: string | null;
  readonly author: { readonly login: string } | null;
}

/** The sole owner of GitHub webhook action and item interpretation. */
export function classifyGitHubEvent(event: NormalizedGitHubEvent): GitHubClassifiedEvent {
  if (event.type === "issues") return classifyIssue(event);
  if (event.type === "pull_request") return classifyPullRequest(event);
  if (event.type === "issue_comment") return classifyIssueComment(event);
  if (event.type === "pull_request_review") return classifyReview(event);
  if (event.type === "pull_request_review_comment") return classifyReviewComment(event);
  if (event.type === "workflow_run") return classifyWorkflowRun(event);
  return emptyClassification();
}

function classifyWorkflowRun(event: NormalizedGitHubEvent): GitHubClassifiedEvent {
  const parsed = WorkflowRunPayloadSchema.safeParse(event.payload);
  if (!parsed.success) return emptyClassification();
  const { action, workflow_run: run, sender } = parsed.data;
  const number = run.pull_requests[0]?.number;
  return {
    ...emptyClassification(),
    semanticEvent: action === "completed" ? "github.workflow_run_completed" : undefined,
    pullRequest: number === undefined ? null : { draft: null, headSha: run.head_sha },
    actor: sender?.login ?? "",
    item:
      number === undefined
        ? null
        : {
            type: "pull_request",
            number,
            title: run.display_title ?? null,
            body: null,
            url: `https://github.com/${event.repo}/pull/${String(number)}`,
            author: null,
          },
  };
}

function classifyIssue(event: NormalizedGitHubEvent): GitHubClassifiedEvent {
  const payload = IssuesPayloadSchema.parse(event.payload);
  const item = payload.issue === undefined ? null : itemFor("issue", payload.issue);
  return {
    semanticEvent: issueSemanticEvent(payload.action),
    pullRequest: null,
    actor: payload.sender?.login ?? "",
    text: textFor(item),
    labels: labelsFor(payload.issue?.labels),
    changedLabel: payload.action === "labeled" ? payload.label?.name : undefined,
    item,
  };
}

function classifyPullRequest(event: NormalizedGitHubEvent): GitHubClassifiedEvent {
  const payload = PullRequestPayloadSchema.parse(event.payload);
  const item =
    payload.pull_request === undefined ? null : itemFor("pull_request", payload.pull_request);
  return {
    semanticEvent: pullRequestSemanticEvent(payload.action),
    pullRequest: pullRequestStatus(payload.pull_request),
    actor: payload.sender?.login ?? "",
    text: textFor(item),
    labels: labelsFor(payload.pull_request?.labels),
    changedLabel: payload.action === "labeled" ? payload.label?.name : undefined,
    item,
  };
}

function pullRequestStatus(
  pullRequest: ReturnType<typeof PullRequestPayloadSchema.parse>["pull_request"],
): GitHubClassifiedEvent["pullRequest"] {
  if (pullRequest === undefined) return null;
  return { draft: pullRequest.draft ?? null, headSha: pullRequest.head?.sha ?? null };
}

function classifyIssueComment(event: NormalizedGitHubEvent): GitHubClassifiedEvent {
  const payload = IssueCommentPayloadSchema.parse(event.payload);
  const isPullRequest = payload.issue?.pull_request !== undefined;
  return {
    semanticEvent: commentSemanticEvent(payload.action, isPullRequest),
    pullRequest: null,
    actor: payload.sender?.login ?? payload.comment?.user?.login ?? "",
    text: payload.comment?.body ?? "",
    labels: labelsFor(payload.issue?.labels),
    changedLabel: undefined,
    item: issueCommentItem(payload.issue, isPullRequest),
  };
}

function issueCommentItem(
  issue: ReturnType<typeof IssueCommentPayloadSchema.parse>["issue"],
  isPullRequest: boolean,
): GitHubClassifiedItem | null {
  return issue === undefined ? null : itemFor(isPullRequest ? "pull_request" : "issue", issue);
}

function classifyReview(event: NormalizedGitHubEvent): GitHubClassifiedEvent {
  const payload = PullRequestReviewPayloadSchema.parse(event.payload);
  return {
    ...emptyClassification(),
    semanticEvent: reviewSemanticEvent(payload.action),
    pullRequest: pullRequestStatus(payload.pull_request),
    actor: payload.sender?.login ?? payload.review?.user?.login ?? "",
    text: payload.review?.body ?? "",
    labels: labelsFor(payload.pull_request?.labels),
    item: payload.pull_request === undefined ? null : itemFor("pull_request", payload.pull_request),
  };
}

function classifyReviewComment(event: NormalizedGitHubEvent): GitHubClassifiedEvent {
  const payload = PullRequestReviewCommentPayloadSchema.parse(event.payload);
  return {
    ...emptyClassification(),
    semanticEvent: reviewCommentSemanticEvent(payload.action),
    pullRequest: pullRequestStatus(payload.pull_request),
    actor: payload.sender?.login ?? payload.comment?.user?.login ?? "",
    text: payload.comment?.body ?? "",
    labels: labelsFor(payload.pull_request?.labels),
    item: payload.pull_request === undefined ? null : itemFor("pull_request", payload.pull_request),
  };
}

function emptyClassification(): GitHubClassifiedEvent {
  return {
    semanticEvent: undefined,
    pullRequest: null,
    actor: "",
    text: "",
    labels: [],
    changedLabel: undefined,
    item: null,
  };
}

function issueSemanticEvent(action: string | undefined): GitHubSemanticEvent | undefined {
  if (action === "opened") return "github.issue_created";
  if (action === "labeled") return "github.issue_label_added";
  return undefined;
}

function pullRequestSemanticEvent(action: string | undefined): GitHubSemanticEvent | undefined {
  if (action === "opened") return "github.pull_request_created";
  if (action === "ready_for_review") return "github.pull_request_ready_for_review";
  if (action === "synchronize") return "github.pull_request_synchronized";
  if (action === "labeled") return "github.pull_request_label_added";
  return undefined;
}

function reviewSemanticEvent(action: string | undefined): GitHubSemanticEvent | undefined {
  return action === "submitted" ? "github.pull_request_review_submitted" : undefined;
}

function reviewCommentSemanticEvent(action: string | undefined): GitHubSemanticEvent | undefined {
  return action === "created" ? "github.pull_request_review_comment_created" : undefined;
}

function commentSemanticEvent(
  action: string | undefined,
  isPullRequest: boolean,
): GitHubSemanticEvent | undefined {
  if (action !== "created") return undefined;
  return isPullRequest ? "github.pull_request_comment_created" : "github.issue_comment_created";
}

function itemFor(
  type: GitHubClassifiedItem["type"],
  item: {
    number?: number | undefined;
    title?: string | undefined;
    body?: string | undefined;
    html_url?: string | undefined;
    user?: { login?: string | undefined } | undefined;
  },
): GitHubClassifiedItem {
  return {
    type,
    number: item.number ?? null,
    title: item.title ?? null,
    body: item.body ?? null,
    url: item.html_url ?? null,
    author: item.user?.login === undefined ? null : { login: item.user.login },
  };
}

function textFor(item: GitHubClassifiedItem | null): string {
  return [item?.title ?? "", item?.body ?? ""].filter((value) => value.length > 0).join("\n");
}

function labelsFor(
  labels: readonly { name?: string | undefined }[] | undefined,
): readonly string[] {
  return labels?.flatMap((label) => (label.name === undefined ? [] : [label.name])) ?? [];
}
