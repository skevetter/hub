import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { NormalizedGitHubEventSchema } from "../auth/github-events.js";
import type { TriggerFilter } from "../config/index.js";
import { NormalizedDiscordMessageEventSchema } from "./discord/events.js";
import { matchDiscordTriggers } from "./discord/match.js";
import { matchTriggers } from "./github/match.js";
import { inputFilterMiss } from "./invocation.js";
import { NormalizedLinearEventSchema, type NormalizedLinearEvent } from "./linear/events.js";
import { matchLinearTriggers } from "./linear/match.js";
import { NormalizedSlackMentionEventSchema } from "./slack/events.js";
import { matchSlackTriggers } from "./slack/match.js";

type Match = (filters: TriggerFilter, onFiltered: (reason: string) => void) => readonly unknown[];

/** The reason given, having checked that there is one exactly when nothing matched. */
function reasonFrom(match: Match, filters: TriggerFilter): string | undefined {
  const reasons: string[] = [];
  const matched = match(filters, (reason) => reasons.push(reason));
  assert.equal(matched.length === 0, reasons.length === 1, JSON.stringify(reasons));
  return reasons[0];
}

function github(
  on: string,
  type: string,
  payload: Record<string, unknown>,
  appSlug?: string,
): Match {
  const event = NormalizedGitHubEventSchema.parse({
    id: "event",
    type,
    repo: "acme/api",
    repositoryId: 7,
    installationId: 4242,
    payload,
    createdAt: "2026-12-01T00:00:00.000Z",
  });
  return (filters, onFiltered) =>
    matchTriggers(
      { triggers: [{ name: "t", on, filters }], onFiltered },
      event,
      "connection",
      appSlug,
    );
}

const author = { login: "octocat" };
const item = { number: 12, title: "T", body: "", user: { login: "octocat" }, labels: [] };

const comment = github("github.issue_comment", "issue_comment", {
  action: "created",
  issue: { ...item, labels: [{ name: "bug" }] },
  comment: { id: 1, body: "please look", user: author },
  sender: author,
});

const labeled = github("github.issues", "issues", {
  action: "labeled",
  issue: item,
  label: { name: "bug" },
  sender: author,
});

const workflowRun = github("github.workflow_run_completed", "workflow_run", {
  action: "completed",
  sender: author,
  workflow_run: {
    id: 1,
    name: "CI",
    workflow_id: 2,
    run_number: 3,
    head_branch: "main",
    head_sha: "a".repeat(40),
    conclusion: "success",
    status: "completed",
    event: "push",
    run_attempt: 1,
    html_url: "https://github.com/acme/api/actions/runs/1",
    head_repository: { id: 7 },
  },
});

const allowed = { from_users: ["octocat"] };

describe("why a GitHub trigger turns an event away", () => {
  it.each<[Match, TriggerFilter, string]>([
    [comment, { from_users: ["hubot"] }, "Sender octocat is not an allowed user"],
    [comment, {}, "This trigger allows no user"],
    [
      comment,
      { ...allowed, repo: "acme/app" },
      "Repository is acme/api; this trigger watches acme/app",
    ],
    [
      comment,
      { ...allowed, connectionId: "other" },
      "The event came through another connection than this trigger's",
    ],
    [comment, { ...allowed, pattern: "@paseo" }, "Comment does not start with @paseo"],
    [comment, { ...allowed, contains: "@paseo" }, "Comment does not contain @paseo"],
    [
      comment,
      { ...allowed, exclude_contains: "look" },
      "Comment contains look, which this trigger excludes",
    ],
    [comment, { ...allowed, number: 7 }, "Pull request or issue is #12; this trigger wants #7"],
    [comment, { ...allowed, labels: ["ready"] }, "Labels are bug; this trigger wants ready"],
    [labeled, { ...allowed, label: "ready" }, "Label is bug; this trigger wants ready"],
    [
      workflowRun,
      { ...allowed, conclusions: ["failure"] },
      "Conclusion is success; this trigger wants failure",
    ],
    [
      workflowRun,
      { ...allowed, conclusions: ["success"], branches: ["release"] },
      "Branch is main; this trigger wants release",
    ],
    [
      workflowRun,
      { ...allowed, conclusions: ["success"], workflows: ["Deploy"] },
      "Workflow is CI; this trigger wants Deploy",
    ],
  ])("says it in words (%#)", (match, filters, reason) => {
    assert.equal(reasonFrom(match, filters), reason);
  });

  it("gives no reason for an event it starts on", () => {
    assert.equal(reasonFrom(comment, { ...allowed, contains: "look" }), undefined);
    assert.equal(reasonFrom(labeled, { ...allowed, label: "BUG" }), undefined);
  });

  it("names an input the event did not give the wanted value", () => {
    assert.equal(
      inputFilterMiss({ status: "passed" }, { status: "failed" }),
      "Input status is passed; this trigger wants failed",
    );
    assert.equal(
      inputFilterMiss({}, { env: "prod" }),
      "Input env is not set; this trigger wants prod",
    );
    assert.equal(inputFilterMiss({ env: "prod" }, { env: "prod" }), undefined);
  });
});

const slackEvent = NormalizedSlackMentionEventSchema.parse({
  type: "mention",
  id: "Ev1",
  teamId: "T1",
  appId: "A1",
  channelId: "C1",
  messageTs: "1.000001",
  threadTs: null,
  eventTs: "1.000001",
  eventTime: 1,
  content: "<@BOT> deploy now",
  author: { id: "U1", username: "ada" },
  createdAt: "2026-12-01T00:00:00.000Z",
});

function slack(event = slackEvent): Match {
  return (filters, onFiltered) =>
    matchSlackTriggers(
      { triggers: [{ name: "t", on: "slack.mention", filters }], onFiltered },
      event,
      "BOT",
    );
}

describe("why a Slack trigger turns a message away", () => {
  const ada = { from_users: ["ada"] };
  it.each<[Match, TriggerFilter, string | undefined]>([
    [slack(), ada, undefined],
    [slack({ ...slackEvent, content: "deploy" }), ada, "Message does not mention the bot"],
    [slack(), { from_users: ["grace"] }, "Sender ada is not an allowed user"],
    [slack(), { ...ada, workspace: "T2" }, "Workspace is T1; this trigger watches T2"],
    [slack(), { ...ada, channels: ["C2", "C3"] }, "Channel is C1; this trigger watches C2 or C3"],
    [slack(), { ...ada, contains: "rollback" }, "Message does not start with rollback"],
  ])("says it in words (%#)", (match, filters, reason) => {
    assert.equal(reasonFrom(match, filters), reason);
  });
});

const BOT = "900";
const discordEvent = NormalizedDiscordMessageEventSchema.parse({
  type: "mention",
  id: "1",
  guildId: "100",
  channelId: "200",
  threadId: null,
  parentChannelId: null,
  messageId: "1",
  content: `<@${BOT}> deploy now`,
  mentionedUserIds: [BOT],
  author: { id: "400", username: "ada", bot: false },
  createdAt: "2026-12-01T00:00:00.000Z",
  attachments: [],
  referencedMessage: null,
});

function discord(event = discordEvent): Match {
  return (filters, onFiltered) =>
    matchDiscordTriggers(
      { triggers: [{ name: "t", on: "discord.mention", filters }], onFiltered },
      event,
      BOT,
    );
}

describe("why a Discord trigger turns a message away", () => {
  const ada = { from_users: ["ada"] };
  it.each<[Match, TriggerFilter, string | undefined]>([
    [discord(), ada, undefined],
    [discord({ ...discordEvent, mentionedUserIds: [] }), ada, "Message does not mention the bot"],
    [discord(), { from_users: ["grace"] }, "Sender ada is not an allowed user"],
    [discord(), { ...ada, guild: "101" }, "Server is 100; this trigger watches 101"],
    [discord(), { ...ada, channels: ["201"] }, "Channel is 200; this trigger watches 201"],
    [discord(), { ...ada, pattern: "rollback" }, "Message does not start with rollback"],
  ])("says it in words (%#)", (match, filters, reason) => {
    assert.equal(reasonFrom(match, filters), reason);
  });
});

const issue = {
  id: "i1",
  title: "T",
  description: null,
  projectId: "p1",
  stateId: "s1",
  assigneeId: "a1",
  labelIds: ["bug"],
};
const linearComment = NormalizedLinearEventSchema.parse({
  type: "comment",
  action: "create",
  id: "c1",
  organizationId: "o",
  actor: { id: "u1", name: "Ada" },
  comment: { id: "c1", body: "please look", issueId: "i1" },
  issue,
});
const linearIssue = NormalizedLinearEventSchema.parse({
  type: "issue",
  action: "update",
  id: "i1",
  organizationId: "o",
  actor: null,
  issue,
  updatedFrom: {},
});

function linear(on: string, event: NormalizedLinearEvent): Match {
  return (filters, onFiltered) =>
    matchLinearTriggers({ triggers: [{ name: "t", on, filters }], onFiltered }, event);
}

describe("why a Linear trigger turns an event away", () => {
  const commented = linear("linear.comment_created", linearComment);
  const entered = linear("linear.issue_entered_scope", linearIssue);
  const ada = { from_users: ["u1"] };
  it.each<[Match, TriggerFilter, string | undefined]>([
    [commented, ada, undefined],
    [commented, { from_users: ["u2"] }, "Sender Ada is not an allowed user"],
    [commented, { ...ada, project: "p2" }, "Project is p1; this trigger watches p2"],
    [commented, { ...ada, states: ["s2"] }, "State is s1; this trigger wants s2"],
    [commented, { ...ada, assignees: ["a2"] }, "Assignee is a1; this trigger wants a2"],
    [commented, { ...ada, labels: ["ready"] }, "Issue does not have label ready"],
    [
      commented,
      { ...ada, exclude_labels: ["bug"] },
      "Issue has label bug, which this trigger excludes",
    ],
    [commented, { ...ada, contains: "@paseo" }, "Comment does not contain @paseo"],
    [commented, { ...ada, pattern: "@paseo" }, "Comment does not start with @paseo"],
    [entered, {}, "Issue was already in this trigger's scope"],
  ])("says it in words (%#)", (match, filters, reason) => {
    assert.equal(reasonFrom(match, filters), reason);
  });
});
