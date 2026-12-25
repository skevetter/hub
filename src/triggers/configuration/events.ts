export const NOTIFICATION_FROM_USERS_MESSAGE =
  "github.notification has no commenter or author, so it does not accept from_users.";

export const REPLY_DESTINATION_REQUIRED = "reply_message requires a Linear event.";
export const REPLY_AUDIENCE_REQUIRED =
  "reply_message requires named Linear users in filters.from_users.";

export const LINEAR_WILDCARD_UNSUPPORTED =
  'Linear events match named users, so filters.from_users cannot contain "*". Enter specific Linear user IDs.';

function isLinearEvent(eventName: string): boolean {
  return isEditorEvent(eventName) && eventDefinition(eventName).provider === "linear";
}

export function hasReplyDestination(eventName: string): boolean {
  return isLinearEvent(eventName);
}

/** The Linear matcher compares actor ids only, so a wildcard would be accepted and never match. */
export function linearAudienceError(
  eventName: string,
  users: readonly string[] | undefined,
): string | undefined {
  if (!isLinearEvent(eventName)) return undefined;
  return users?.some((user) => user.trim() === "*") ? LINEAR_WILDCARD_UNSUPPORTED : undefined;
}

export function replyMessageError(
  eventName: string,
  users: readonly string[] | undefined,
): string | undefined {
  if (!hasReplyDestination(eventName)) return REPLY_DESTINATION_REQUIRED;
  if (!users?.length || users.some((user) => user.trim() === "" || user.trim() === "*"))
    return REPLY_AUDIENCE_REQUIRED;
  return undefined;
}

/** The filters the notification poll can evaluate. Anything else would be ignored silently. */
export const NOTIFICATION_FILTER_KEYS = ["repo", "reason", "contains", "pattern"] as const;

/**
 * The notification reasons a script may run for. They are the ones tied to the user's own work: a
 * thread they created, an assignment, a review request, a state change, a CI result. This does not
 * make them outsider-proof. On a public repository anyone can comment on a thread the user created
 * (reason `author`), change the state of a thread the user follows (`state_change`), and push code
 * that starts a run the user is told about (`ci_activity`, possibly). The excluded reasons are the
 * ones anyone can cause at will, such as a mention. The script text stays fixed, so an outsider
 * controls only when the script runs and what `HUB_EVENT_JSON` holds. That is why event data is
 * untrusted and why script triggers belong on private repositories.
 */
export const SCRIPT_NOTIFICATION_REASONS = [
  "author",
  "assign",
  "review_requested",
  "state_change",
  "ci_activity",
] as const;

export type QualifierKey =
  | "label"
  | "labels"
  | "exclude_labels"
  | "repo"
  | "reason"
  | "conclusions"
  | "branches"
  | "workflows"
  | "max_consecutive_failures"
  | "include_failed_logs"
  | "report_on_failure"
  | "number"
  | "review_states"
  | "project"
  | "states"
  | "assignees"
  | "workspace"
  | "guild"
  | "channels"
  | "pattern"
  | "contains"
  | "exclude_contains"
  | "inputs";

export type QualifierValues = Partial<Record<QualifierKey, string>>;

export interface QualifierDefinition {
  key: QualifierKey;
  kind: "text" | "list" | "inputs" | "count" | "number" | "flag";
  label: string;
  description: string;
  required: boolean;
}

interface EventDefinition {
  provider:
    | "github"
    | "slack"
    | "discord"
    | "linear"
    | "manual"
    | "schedule"
    | "github_notification";
  label: string;
  origin: "hub" | "provider";
  audience: "wildcard" | "named" | "optional" | "none";
  qualifiers: readonly QualifierDefinition[];
  receiptSource?: string;
}

function text(key: QualifierKey, label: string, description: string): QualifierDefinition {
  return { key, label, description, kind: "text", required: false };
}

function list(key: QualifierKey, label: string, description: string): QualifierDefinition {
  return { key, label, description, kind: "list", required: false };
}

const INPUTS: QualifierDefinition = {
  key: "inputs",
  kind: "inputs",
  label: "Input matches",
  description:
    'Compare declared input values using a JSON object, for example {"action":"deploy"}.',
  required: false,
};

function event(
  provider: EventDefinition["provider"],
  label: string,
  qualifiers: readonly QualifierDefinition[],
  { audience, receiptSource }: Pick<EventDefinition, "audience" | "receiptSource">,
): EventDefinition {
  return {
    provider,
    label,
    qualifiers,
    audience,
    ...(receiptSource === undefined ? {} : { receiptSource }),
    origin:
      provider === "manual" || provider === "schedule" || provider === "github_notification"
        ? "hub"
        : "provider",
  };
}

const REPO = text("repo", "Repository", "Use owner/name. Leave blank for any repository.");
const ITEM_NUMBER: QualifierDefinition = {
  key: "number",
  kind: "number",
  label: "Pull request or issue number",
  description: "Limit to this one. Leave blank for all.",
  required: false,
};
const ADDED_LABEL = text("label", "Added label", "Match the label added by this event.");
const GITHUB_LABELS = list(
  "labels",
  "Required labels",
  "Use GitHub label names. All must be present.",
);
const CHANNELS = list("channels", "Channels", "Use channel IDs. Any listed channel can match.");

function textFilters(subject: string) {
  return [
    text("pattern", `${subject} starts with`, "Match a literal prefix."),
    text("contains", `${subject} contains`, "Match literal text anywhere in the value."),
  ];
}

function review(label: string, subject: string, extra: readonly QualifierDefinition[] = []) {
  const definition = github(label, subject);
  return { ...definition, qualifiers: [...extra, ...definition.qualifiers] };
}

const REVIEW_STATE_LIST = list(
  "review_states",
  "Review states",
  "approved, changes_requested or commented. Leave blank for any.",
);

function github(label: string, subject: string, addedLabel?: "required" | "optional") {
  return event(
    "github",
    label,
    [
      REPO,
      ITEM_NUMBER,
      ...(addedLabel === undefined
        ? []
        : [{ ...ADDED_LABEL, required: addedLabel === "required" }]),
      GITHUB_LABELS,
      ...textFilters(subject),
      text("exclude_contains", `${subject} excludes`, "Skip events containing this literal text."),
      INPUTS,
    ],
    { audience: "wildcard" },
  );
}

function linear(label: string, kind: "scope" | "assignment" | "comment") {
  const project = text("project", "Project", "Use the Linear project ID.");
  return event(
    "linear",
    label,
    [
      { ...project, required: kind === "scope" },
      list("states", "Workflow states", "Use Linear state IDs. Any listed state can match."),
      list("assignees", "Assignees", "Use Linear user IDs. Any listed assignee can match."),
      list("labels", "Required labels", "Use Linear label IDs. All must be present."),
      list(
        "exclude_labels",
        "Excluded labels",
        "Use Linear label IDs. Any listed label skips the event.",
      ),
      ...(kind === "comment" ? textFilters("Comment") : []),
      INPUTS,
    ],
    {
      audience: kind === "scope" ? "optional" : "named",
      receiptSource: kind === "comment" ? "linear.comment" : "linear.issue",
    },
  );
}

function mention(provider: "slack" | "discord", label: string, scope: QualifierDefinition) {
  return event(
    provider,
    label,
    [
      scope,
      CHANNELS,
      text("pattern", "Command prefix", "Match a command immediately after the bot mention."),
      text(
        "contains",
        "Fallback command prefix",
        "Used when Command prefix is blank. Matches immediately after the bot mention.",
      ),
      INPUTS,
    ],
    { audience: "wildcard" },
  );
}

const EVENTS = {
  "slack.mention": mention(
    "slack",
    "Slack mention",
    text("workspace", "Workspace", "Use the Slack workspace ID."),
  ),
  "discord.mention": mention(
    "discord",
    "Discord mention",
    text("guild", "Server", "Use the Discord server ID."),
  ),
  "github.issue_created": github("GitHub issue created", "Issue text"),
  "github.pull_request_created": github("GitHub pull request created", "Pull request text"),
  "github.pull_request_ready_for_review": github(
    "GitHub pull request ready for review",
    "Pull request text",
  ),
  "github.pull_request_synchronized": github(
    "GitHub pull request updated with new commits",
    "Pull request text",
  ),
  "github.issue_comment_created": github("GitHub issue comment created", "Comment"),
  "github.pull_request_comment_created": github("GitHub pull request comment created", "Comment"),
  "github.issue_label_added": github("GitHub issue label added", "Issue text", "required"),
  "github.pull_request_label_added": github(
    "GitHub pull request label added",
    "Pull request text",
    "required",
  ),
  "github.pull_request_review_submitted": review("GitHub pull request review submitted", "Review", [
    REVIEW_STATE_LIST,
  ]),
  "github.pull_request_review_comment_created": review(
    "GitHub review comment added to the diff",
    "Comment",
  ),
  "github.issue_comment": github("GitHub issue or PR comment webhook", "Comment"),
  "github.issues": github("GitHub issue webhook", "Issue text", "optional"),
  "github.pull_request": github("GitHub pull request webhook", "Pull request text", "optional"),
  "github.pull_request_review": github("GitHub pull request review webhook", "Review"),
  "github.pull_request_review_comment": github("GitHub review comment webhook", "Comment"),
  "github.workflow_run_completed": event(
    "github",
    "GitHub Actions workflow finished",
    [
      REPO,
      ITEM_NUMBER,
      {
        ...list(
          "conclusions",
          "Results",
          "GitHub results such as failure, timed_out, startup_failure or success.",
        ),
        required: true,
      },
      list("branches", "Branches", "Exact branch names. Any listed branch can match."),
      list("workflows", "Workflow names", "Exact workflow names. Any listed one can match."),
      {
        key: "max_consecutive_failures",
        kind: "count",
        label: "Failures in a row",
        description:
          "Stop starting runs once a branch fails this many times running. Blank means 3.",
        required: false,
      },
      {
        key: "include_failed_logs",
        kind: "flag",
        label: "Include failed job logs",
        description:
          "Add the last 200 log lines of up to 3 failed jobs to the event. Anyone who can change the code or the workflow can write those lines.",
        required: false,
      },
      {
        key: "report_on_failure",
        kind: "flag",
        label: "Post findings from an unfinished run",
        description:
          "When a run fails or runs out of time, comment with what the agent had said, on the pull request or commit.",
        required: false,
      },
      INPUTS,
    ],
    { audience: "wildcard", receiptSource: "github.workflow_run" },
  ),
  "github.push": event("github", "GitHub push", [REPO, INPUTS], { audience: "wildcard" }),
  "linear.issue_entered_scope": linear("Linear issue entered scope", "scope"),
  "linear.issue_assigned": linear("Linear issue assigned", "assignment"),
  "linear.comment_created": linear("Linear comment created", "comment"),
  "github.notification": event(
    "github_notification",
    "GitHub notification",
    [
      REPO,
      text(
        "reason",
        "Reason",
        "Use a GitHub notification reason such as mention or review_requested.",
      ),
      ...textFilters("Title"),
    ],
    { audience: "none" },
  ),
  "schedule.tick": event("schedule", "Schedule", [], { audience: "none" }),
  "manual.run": event("manual", "Manual run", [INPUTS], {
    audience: "wildcard",
    receiptSource: "webhook.received",
  }),
};

export type EditorEvent = keyof typeof EVENTS;
export const EDITOR_EVENTS = Object.keys(EVENTS).filter(isEditorEvent);

export function isEditorEvent(value: string): value is EditorEvent {
  return Object.hasOwn(EVENTS, value);
}

export function isTriggerableReceiptSource(source: string): boolean {
  return (
    isEditorEvent(source) ||
    EDITOR_EVENTS.some((eventId) => EVENTS[eventId].receiptSource === source)
  );
}

export function parseEditorEvent(value: string): EditorEvent {
  return isEditorEvent(value) ? value : "manual.run";
}

export function eventDefinition(eventId: EditorEvent): EventDefinition {
  return EVENTS[eventId];
}

const CHECKOUT_REPO: QualifierDefinition = {
  key: "repo",
  kind: "text",
  label: "Repository",
  description: "Use owner/name of the repository checked out there.",
  required: true,
};

/** The event's filters. A form tied to one checkout also asks which repository that is. */
export function formQualifiers(
  eventId: EditorEvent,
  repositoryRequired = false,
): readonly QualifierDefinition[] {
  const { qualifiers } = eventDefinition(eventId);
  if (!repositoryRequired) return qualifiers;
  return qualifiers.map((qualifier) => (qualifier.key === "repo" ? CHECKOUT_REPO : qualifier));
}
