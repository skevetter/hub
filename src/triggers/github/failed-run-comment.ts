import { isNoRoomReason } from "../../daemons/capacity-mark.js";
import { isOfflineReason } from "../../daemons/offline-mark.js";
import { modelCallSentence } from "../../run-timeline/model-call-failure.js";
import type { GitHubCommentClient, GitHubReplyTarget } from "./reply.js";

const TIMEOUT_REASONS: ReadonlySet<string> = new Set([
  "step_idle_timeout",
  "step_hard_timeout",
  "whole_run_timeout",
  "workflow_timed_out",
]);

export type FailedRunCommentClient = Pick<
  GitHubCommentClient,
  "createIssueComment" | "createCommitComment" | "findIssueCommentByMarker"
>;

interface FailedRunComment {
  installationId: number;
  repository: string;
  target: GitHubReplyTarget;
  triggerRunId: string;
  reason: string;
  report?: string;
}

function causeOf(reason: string): string {
  if (isOfflineReason(reason)) return `did not finish: ${reason}`;
  const timedOut = TIMEOUT_REASONS.has(reason) || isNoRoomReason(reason);
  return timedOut ? "ran out of time" : "stopped before it could finish";
}

/**
 * What an unfinished run found, as one comment. The words are fenced: the agent read logs and code
 * others wrote, so they must not mention anyone or render as links.
 */
export function failedRunCommentBody(reason: string, report?: string): string {
  const model = modelCallSentence(reason);
  if (model !== undefined) return model;
  const cause = causeOf(reason);
  if (report === undefined) return `This run ${cause}.`;
  const longest = Math.max(2, ...Array.from(report.matchAll(/`+/gu), ([run]) => run.length));
  const fence = "`".repeat(longest + 1);
  return `This run ${cause}. What the agent had said:\n\n${fence}text\n${report}\n${fence}`;
}

export async function postFailedRunComment(
  comments: FailedRunCommentClient,
  input: FailedRunComment,
): Promise<void> {
  const [owner = "", repo = ""] = input.repository.split("/");
  const marker = `<!-- hub-failed-run:${input.triggerRunId} -->`;
  const body = `${failedRunCommentBody(input.reason, input.report)}\n\n${marker}`;
  const at = { installationId: input.installationId, owner, repo };
  if ("commitSha" in input.target) {
    await comments.createCommitComment({ ...at, commitSha: input.target.commitSha, body });
    return;
  }
  const issue = { ...at, issueNumber: input.target.issueNumber };
  if ((await comments.findIssueCommentByMarker({ ...issue, marker })) !== undefined) return;
  await comments.createIssueComment({ ...issue, body });
}
