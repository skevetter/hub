import { z } from "zod";
import type { NormalizedGitHubEvent } from "../../auth/github-events.js";
import { REVIEW_STATES } from "./review-states.js";

/** A diff hunk runs from its start to the commented line, so the end of a long one matters. */
const MAX_DIFF_HUNK_LENGTH = 4_000;

const Text = z.string().nullable().catch(null);
const Id = z.number().nullable().catch(null);

const ReviewSchema = z.object({
  review: z.object({
    id: Id,
    state: z.enum(REVIEW_STATES),
    body: Text,
    html_url: Text,
    commit_id: Text,
  }),
});

const ReviewCommentSchema = z.object({
  comment: z.object({
    id: Id,
    body: Text,
    path: z.string(),
    line: Id,
    start_line: Id,
    original_line: Id,
    side: Text,
    diff_hunk: Text,
    commit_id: Text,
    html_url: Text,
    in_reply_to_id: Id,
    pull_request_review_id: Id,
  }),
});

export interface GitHubReviewData {
  id: number | null;
  state: (typeof REVIEW_STATES)[number];
  body: string | null;
  url: string | null;
  commit_id: string | null;
}

export interface GitHubReviewCommentData {
  id: number | null;
  review_id: number | null;
  in_reply_to_id: number | null;
  body: string | null;
  path: string;
  line: number | null;
  start_line: number | null;
  original_line: number | null;
  side: string | null;
  diff_hunk: string | null;
  commit_id: string | null;
  url: string | null;
}

export function readReview(event: NormalizedGitHubEvent): GitHubReviewData | undefined {
  if (event.type !== "pull_request_review") return undefined;
  const parsed = ReviewSchema.safeParse(event.payload);
  if (!parsed.success) return undefined;
  const { html_url: url, ...review } = parsed.data.review;
  return { ...review, url };
}

export function readReviewComment(
  event: NormalizedGitHubEvent,
): GitHubReviewCommentData | undefined {
  if (event.type !== "pull_request_review_comment") return undefined;
  const parsed = ReviewCommentSchema.safeParse(event.payload);
  if (!parsed.success) return undefined;
  const {
    html_url: url,
    pull_request_review_id: reviewId,
    diff_hunk: hunk,
    ...comment
  } = parsed.data.comment;
  return {
    ...comment,
    review_id: reviewId,
    diff_hunk: hunk?.slice(-MAX_DIFF_HUNK_LENGTH) ?? null,
    url,
  };
}
