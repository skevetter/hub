import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { createGitHubReplyExecutor, githubReplyAvailable } from "./reply.js";

describe("GitHub reply output", () => {
  it("posts a comment to the originating issue or pull request", async () => {
    const createIssueComment = vi.fn(() => Promise.resolve({ id: 1 }));
    const outputContext = {
      provider: "github",
      target: { installationId: 42, repository: "getpaseo/hub" },
      event: { github: { item: { number: 92 } } },
    };

    assert.equal(githubReplyAvailable(outputContext), true);
    await createGitHubReplyExecutor({
      client: { createIssueComment, createCommitComment: vi.fn() },
    })({
      agentExecutionId: "execution-1",
      toolType: "github.reply",
      args: { content: "Shipped." },
      outputContext,
    });

    assert.deepEqual(createIssueComment.mock.calls, [
      [
        {
          installationId: 42,
          owner: "getpaseo",
          repo: "hub",
          issueNumber: 92,
          body: "Shipped.",
        },
      ],
    ]);
  });

  it("does not advertise reply when the event has no conversation item", () => {
    assert.equal(
      githubReplyAvailable({
        provider: "github",
        target: { installationId: 42, repository: "getpaseo/hub" },
        event: { github: { item: null } },
      }),
      false,
    );
  });
});

describe("GitHub reply launcher link", () => {
  it("appends Open in Paseo to the comment", async () => {
    const url = "https://hub.example/open/executions/00000000-0000-4000-8000-000000000001";
    const comments: string[] = [];
    await createGitHubReplyExecutor({
      client: {
        createCommitComment: vi.fn(),
        async createIssueComment(comment) {
          comments.push(comment.body);
          return { id: 1 };
        },
      },
    })({
      agentExecutionId: "execution-1",
      toolType: "github.reply",
      args: { content: "Shipped." },
      openInPaseoUrl: url,
      outputContext: {
        provider: "github",
        target: { installationId: 42, repository: "getpaseo/hub" },
        event: { github: { item: { number: 92 } } },
      },
    });

    assert.deepEqual(comments, [`Shipped.\n\n[Open in Paseo](${url})`]);
  });
});

describe("GitHub reply to a workflow run with no pull request", () => {
  const context = (fork: boolean) => ({
    provider: "github",
    target: { installationId: 42, repository: "getpaseo/hub" },
    event: { github: { item: null, workflow_run: { head_sha: "abc123", fork } } },
  });
  const reply = async (outputContext: unknown) => {
    const createIssueComment = vi.fn(() => Promise.resolve({ id: 1 }));
    const createCommitComment = vi.fn(() => Promise.resolve({ id: 2 }));
    const execute = createGitHubReplyExecutor({
      client: { createIssueComment, createCommitComment },
    });
    await execute({
      agentExecutionId: "execution-1",
      toolType: "github.reply",
      args: { content: "Found it." },
      outputContext,
    });
    return { createIssueComment, createCommitComment };
  };

  it("comments on the commit", async () => {
    assert.equal(githubReplyAvailable(context(false)), true);
    const { createIssueComment, createCommitComment } = await reply(context(false));
    assert.equal(createIssueComment.mock.calls.length, 0);
    assert.deepEqual(createCommitComment.mock.calls, [
      [
        {
          installationId: 42,
          owner: "getpaseo",
          repo: "hub",
          commitSha: "abc123",
          body: "Found it.",
        },
      ],
    ]);
  });

  it("refuses a run from a fork", async () => {
    assert.equal(githubReplyAvailable(context(true)), false);
    await assert.rejects(reply(context(true)), /no issue or pull request/u);
  });
});
