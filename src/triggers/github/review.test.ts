import { describe, expect, it } from "vitest";
import type { NormalizedGitHubEvent } from "../../auth/github-events.js";
import { matchTriggers } from "./match.js";
import { readReview, readReviewComment } from "./review.js";

const SUBMITTED = "github.pull_request_review_submitted";
const COMMENTED = "github.pull_request_review_comment_created";

function event(
  type: "pull_request_review" | "pull_request_review_comment",
  { action, sender = "reviewer", ...payload }: Record<string, unknown> & { sender?: string },
): NormalizedGitHubEvent {
  return {
    id: "delivery-1",
    type,
    repo: "acme/app",
    repositoryId: 1,
    installationId: 2,
    createdAt: "2026-01-01T00:00:00.000Z",
    payload: {
      action,
      sender: { login: sender },
      pull_request: { number: 7, user: { login: "author" }, head: { sha: "abc123" } },
      ...payload,
    },
  };
}

function submitted(overrides: { action?: string; state?: string; sender?: string } = {}) {
  const { action = "submitted", state = "changes_requested", sender } = overrides;
  return event("pull_request_review", {
    action,
    ...(sender === undefined ? {} : { sender }),
    review: { id: 5, state, body: "Please fix", html_url: "https://example.test/r/5" },
  });
}

const comment = {
  id: 9,
  body: "Off by one",
  path: "src/a.ts",
  line: 12,
  start_line: null,
  side: "RIGHT",
  diff_hunk: "@@ -1 +1 @@",
  pull_request_review_id: 5,
};

function matches(
  delivery: NormalizedGitHubEvent,
  on: string,
  filters: Record<string, unknown> = {},
  appSlug?: string,
) {
  const trigger = { name: "react", on, filters: { from_users: ["*"], ...filters } };
  return matchTriggers({ triggers: [trigger] }, delivery, undefined, appSlug).length === 1;
}

describe("pull request review triggers", () => {
  it("starts only when a review is submitted, in a wanted state", () => {
    expect(matches(submitted(), SUBMITTED)).toBe(true);
    expect(matches(submitted({ action: "edited" }), SUBMITTED)).toBe(false);
    expect(matches(submitted({ action: "dismissed" }), SUBMITTED)).toBe(false);
    const wanted = { review_states: ["changes_requested"] };
    expect(matches(submitted(), SUBMITTED, wanted)).toBe(true);
    expect(matches(submitted({ state: "approved" }), SUBMITTED, wanted)).toBe(false);
  });

  it("starts when a comment is added to the diff, not when it is edited", () => {
    const added = event("pull_request_review_comment", { action: "created", comment });
    const edited = event("pull_request_review_comment", { action: "edited", comment });
    expect(matches(added, COMMENTED)).toBe(true);
    expect(matches(edited, COMMENTED)).toBe(false);
  });

  it("does not let the wildcard cover the author's or the Hub's own replies", () => {
    const author = submitted({ sender: "author" });
    const hub = submitted({ sender: "hub[bot]" });
    expect(matches(author, SUBMITTED, {}, "hub")).toBe(false);
    expect(matches(hub, SUBMITTED, {}, "hub")).toBe(false);
    expect(matches(submitted({ sender: "other[bot]" }), SUBMITTED, {}, "hub")).toBe(true);
    expect(matches(author, SUBMITTED, { from_users: ["author"] }, "hub")).toBe(true);
    // The raw webhook event keeps matching everyone it always has.
    expect(matches(author, "github.pull_request_review", {}, "hub")).toBe(true);
  });

  it("reads the review and where a comment sits in the diff", () => {
    expect(readReview(submitted())).toEqual({
      id: 5,
      state: "changes_requested",
      body: "Please fix",
      url: "https://example.test/r/5",
      commit_id: null,
    });
    const added = event("pull_request_review_comment", {
      action: "created",
      comment: { ...comment, diff_hunk: `${"x".repeat(5_000)}end` },
    });
    const data = readReviewComment(added);
    expect(data).toMatchObject({ path: "src/a.ts", line: 12, side: "RIGHT", review_id: 5 });
    expect(data?.diff_hunk).toHaveLength(4_000);
    expect(data?.diff_hunk?.endsWith("end")).toBe(true);
  });
});
