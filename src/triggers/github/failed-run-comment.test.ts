import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { failedRunCommentBody, postFailedRunComment } from "./failed-run-comment.js";
import type { GitHubReplyTarget } from "./reply.js";

function client(existing?: number) {
  return {
    findIssueCommentByMarker: vi.fn(() => Promise.resolve(existing)),
    createIssueComment: vi.fn(() => Promise.resolve({ id: 1 })),
    createCommitComment: vi.fn(() => Promise.resolve({ id: 2 })),
  };
}

const post = (comments: ReturnType<typeof client>, target: GitHubReplyTarget) =>
  postFailedRunComment(comments, {
    installationId: 42,
    repository: "acme/app",
    target,
    triggerRunId: "run-1",
    reason: "step_hard_timeout",
    report: "add() returns 2.",
  });

describe("the comment for an unfinished run", () => {
  it("says it ran out of time and fences the agent's words", () => {
    assert.equal(
      failedRunCommentBody("whole_run_timeout", "@someone ```js\nx\n```"),
      "This run ran out of time. What the agent had said:\n\n````text\n@someone ```js\nx\n```\n````",
    );
    assert.match(failedRunCommentBody("permission required: Bash", "x"), /stopped before/u);
  });

  it("says which daemon was offline", () => {
    assert.match(
      failedRunCommentBody("daemon vps was offline until the deadline", "x"),
      /^This run did not finish: daemon vps was offline until the deadline\. What/u,
    );
  });

  it.each([undefined, "raw private provider error"])(
    "posts only the fixed model cause with report %s",
    async (report) => {
      const comments = client();
      await postFailedRunComment(comments, {
        installationId: 42,
        repository: "acme/app",
        target: { issueNumber: 7 },
        triggerRunId: "run-1",
        reason: "model_authentication_failed",
        ...(report === undefined ? {} : { report }),
      });
      assert.deepEqual(comments.createIssueComment.mock.calls, [
        [
          {
            installationId: 42,
            owner: "acme",
            repo: "app",
            issueNumber: 7,
            body: "The model service refused the sign-in or API key. Sign in again on the daemon or check the API key it uses.\n\n<!-- hub-failed-run:run-1 -->",
          },
        ],
      ]);
    },
  );

  it("is posted once on a pull request", async () => {
    const comments = client();
    await post(comments, { issueNumber: 7 });
    assert.equal(comments.createIssueComment.mock.calls.length, 1);

    const again = client(9);
    await post(again, { issueNumber: 7 });
    assert.equal(again.createIssueComment.mock.calls.length, 0);
  });

  it("goes on the commit when there is no pull request", async () => {
    const comments = client();
    await post(comments, { commitSha: "abc123" });
    assert.equal(comments.createCommitComment.mock.calls.length, 1);
    assert.equal(comments.createIssueComment.mock.calls.length, 0);
  });
});
