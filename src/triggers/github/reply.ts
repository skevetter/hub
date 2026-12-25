import { z } from "zod";
import { withExecutionLink } from "../../agent-executions/reply-link.js";
import type { OutputExecutor } from "../../execution-capabilities/outputs.js";

const GITHUB_COMMENT_BYTE_LIMIT = 262_144;

const GitHubReplyArgsSchema = z.object({ content: z.string().min(1) });
export const GitHubReplyOutputContextSchema = z.object({
  provider: z.literal("github"),
  target: z.object({
    installationId: z.number().int().positive(),
    repository: z.string().min(3),
  }),
  event: z.object({
    github: z.object({
      item: z.object({ number: z.number().int().positive() }).nullable(),
      workflow_run: z.object({ head_sha: z.string().min(1), fork: z.boolean() }).optional(),
    }),
  }),
});

export type GitHubReplyTarget = { issueNumber: number } | { commitSha: string };

/**
 * The pull request or issue the event names. A workflow run without one, such as a push to the
 * default branch, is answered on its commit. A fork's run also names none, and gets no reply.
 */
function replyTarget({
  item,
  workflow_run: run,
}: z.infer<typeof GitHubReplyOutputContextSchema>["event"]["github"]): GitHubReplyTarget | null {
  if (item !== null) return { issueNumber: item.number };
  return run === undefined || run.fork ? null : { commitSha: run.head_sha };
}

/** Where a comment about this event goes, or `null` when there is nowhere to put one. */
export function githubReplyTarget(context: unknown): GitHubReplyTarget | null {
  const parsed = GitHubReplyOutputContextSchema.safeParse(context);
  return parsed.success ? replyTarget(parsed.data.event.github) : null;
}

export function githubReplyAvailable(outputContext: unknown): boolean {
  return githubReplyTarget(outputContext) !== null;
}

export interface GitHubReplyClient {
  createIssueComment(input: {
    installationId: number;
    owner: string;
    repo: string;
    issueNumber: number;
    body: string;
  }): Promise<{ id: number }>;
  createCommitComment(input: {
    installationId: number;
    owner: string;
    repo: string;
    commitSha: string;
    body: string;
  }): Promise<{ id: number }>;
}

export interface GitHubCommentClient extends GitHubReplyClient {
  findIssueCommentByMarker(input: {
    installationId: number;
    owner: string;
    repo: string;
    issueNumber: number;
    marker: string;
    since?: string;
  }): Promise<number | undefined>;
  updateIssueComment(input: {
    installationId: number;
    owner: string;
    repo: string;
    commentId: number;
    body: string;
  }): Promise<void>;
}

export function issueCommentsPath(owner: string, repo: string, issueNumber: number): string {
  return `${repositoryPath(owner, repo)}/issues/${issueNumber}/comments`;
}

export function issueCommentPath(owner: string, repo: string, commentId: number): string {
  return `${repositoryPath(owner, repo)}/issues/comments/${commentId}`;
}

export function repositoryPath(owner: string, repo: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

export function createGitHubReplyExecutor(options: { client: GitHubReplyClient }): OutputExecutor {
  return async function executeGitHubReply(input) {
    const args = GitHubReplyArgsSchema.parse(input.args);
    const context = GitHubReplyOutputContextSchema.parse(input.outputContext);
    const target = replyTarget(context.event.github);
    if (target === null) throw new Error("GitHub event has no issue or pull request to reply to");
    const [owner, repo] = splitRepository(context.target.repository);
    const linkedContent = withExecutionLink(args.content, input.openInPaseoUrl);
    const comment = {
      installationId: context.target.installationId,
      owner,
      repo,
      body:
        Buffer.byteLength(linkedContent) <= GITHUB_COMMENT_BYTE_LIMIT
          ? linkedContent
          : args.content,
    };
    if ("issueNumber" in target) {
      await options.client.createIssueComment({ ...comment, issueNumber: target.issueNumber });
    } else {
      await options.client.createCommitComment({ ...comment, commitSha: target.commitSha });
    }
  };
}

function splitRepository(fullName: string): [owner: string, repo: string] {
  const [owner, repo, extra] = fullName.split("/");
  if (
    owner === undefined ||
    repo === undefined ||
    extra !== undefined ||
    owner === "" ||
    repo === ""
  ) {
    throw new Error(`invalid GitHub repository: ${fullName}`);
  }
  return [owner, repo];
}
