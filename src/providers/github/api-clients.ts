import type { GitHubAuth } from "../../auth/github.js";
import {
  createGitHubReactionClient,
  type GitHubReactionClient,
} from "../../triggers/github/provider.js";
import { createGitHubWorkflowRunClient } from "../../triggers/github/workflow-run.js";
import { createGitHubCommentClient } from "./comment-client.js";

/** The GitHub API clients Hub itself uses while matching and reporting on a run. */
export function createGitHubApiClients(
  appAuth: GitHubAuth,
  appSlug: string,
  overrides: { reactionClient?: GitHubReactionClient; fetch?: typeof fetch } = {},
) {
  return {
    reactions: overrides.reactionClient ?? createGitHubReactionClient(appAuth),
    comments: createGitHubCommentClient(appAuth, appSlug),
    workflowRuns: createGitHubWorkflowRunClient(appAuth, overrides.fetch),
  };
}
