import { z } from "zod";
import { isEditorEvent } from "../triggers/configuration/events.js";

/** The webhook each GitHub event a person picks by meaning arrives as. */
const WEBHOOK_SOURCES: Readonly<Record<string, string>> = {
  "github.issue_created": "github.issues",
  "github.issue_label_added": "github.issues",
  "github.pull_request_created": "github.pull_request",
  "github.pull_request_ready_for_review": "github.pull_request",
  "github.pull_request_synchronized": "github.pull_request",
  "github.pull_request_label_added": "github.pull_request",
  "github.issue_comment_created": "github.issue_comment",
  "github.pull_request_comment_created": "github.issue_comment",
  "github.pull_request_review_submitted": "github.pull_request_review",
  "github.pull_request_review_comment_created": "github.pull_request_review_comment",
  "github.workflow_run_completed": "github.workflow_run",
  "linear.issue_entered_scope": "linear.issue",
  "linear.issue_assigned": "linear.issue",
  "linear.comment_created": "linear.comment",
  "manual.run": "webhook.received",
};

/**
 * The receipt sources that can carry these events, so that no other stored event is read.
 * Undefined, meaning read them all, when one of the names is not one Hub knows.
 */
export function eventSources(events: readonly string[]): string[] | undefined {
  if (!events.every(isEditorEvent)) return undefined;
  return [...new Set(events.map((event) => WEBHOOK_SOURCES[event] ?? event))];
}

const GitHubEventSchema = z.object({
  payload: z.object({
    action: z.string().optional(),
    ref: z.string().optional(),
    label: z.object({ name: z.string() }).optional(),
    issue: z.object({ pull_request: z.unknown() }).partial().optional(),
    workflow_run: z
      .object({ name: z.string(), head_branch: z.string().nullable() })
      .partial()
      .optional(),
  }),
});

type GitHubPayload = z.infer<typeof GitHubEventSchema>["payload"];

const ACTIONS: Readonly<Record<string, string>> = {
  synchronize: "updated with new commits",
  ready_for_review: "ready for review",
  converted_to_draft: "converted to draft",
  review_requested: "review requested",
};

function acted(subject: string, { action, label }: GitHubPayload): string {
  if (action === undefined) return subject;
  const words = ACTIONS[action] ?? action.replaceAll("_", " ");
  const named = label !== undefined && (action === "labeled" || action === "unlabeled");
  return named ? `${subject} ${words} ${label.name}` : `${subject} ${words}`;
}

function workflowKind({ workflow_run: run }: GitHubPayload): string {
  const name = run?.name === undefined ? "Workflow" : `${run.name} workflow`;
  return run?.head_branch == null ? name : `${name} on ${run.head_branch}`;
}

const GITHUB_KINDS: Readonly<Record<string, (payload: GitHubPayload) => string>> = {
  "github.workflow_run": workflowKind,
  "github.pull_request": (payload) => acted("Pull request", payload),
  "github.issues": (payload) => acted("Issue", payload),
  "github.issue_comment": ({ issue }) =>
    issue?.pull_request === undefined ? "Issue comment" : "Pull request comment",
  "github.pull_request_review": (payload) => acted("Review", payload),
  "github.pull_request_review_comment": () => "Comment on the diff",
  "github.push": ({ ref }) =>
    ref === undefined ? "Push" : `Push to ${ref.replace(/^refs\/(heads|tags)\//, "")}`,
};

const KINDS: Readonly<Record<string, string>> = {
  "github.notification": "GitHub notification",
  "slack.mention": "Slack mention",
  "discord.mention": "Discord mention",
  "linear.issue": "Linear issue",
  "linear.comment": "Linear comment",
  "webhook.received": "Manual run",
  "schedule.tick": "Schedule",
};

/** What happened, in words: the event's type and, for GitHub, what tells it from its siblings. */
export function eventKind(source: string, payload: unknown): string {
  const describe = GITHUB_KINDS[source];
  if (describe === undefined) return KINDS[source] ?? source;
  const event = GitHubEventSchema.safeParse(payload);
  return describe(event.success ? event.data.payload : {});
}
