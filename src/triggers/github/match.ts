import type {
  CompiledTriggerConfig as CompiledTrigger,
  TriggerFilter,
} from "../../config/index.js";
import type { NormalizedGitHubEvent } from "../../auth/github-events.js";
import { classifyGitHubEvent } from "./classification.js";
import { readReview } from "./review.js";
import { isForkRun, readWorkflowRun, type GitHubWorkflowRun } from "./workflow-run.js";
import type { ExternalTrigger } from "../index.js";
import { matchesInputFilters, parseInvocation, type InvocationParseResult } from "../invocation.js";

type MatchedTriggerDefinition = Pick<CompiledTrigger, "name" | "on" | "filters">;

export interface MatchedTriggerEvent {
  event: NormalizedGitHubEvent;
  trigger: MatchedTriggerDefinition;
}

export function readGitHubInvocationMessage(event: NormalizedGitHubEvent): string {
  return classifyGitHubEvent(event).text;
}

export function readGitHubInvocationParserMessage(
  event: NormalizedGitHubEvent,
  filter: TriggerFilter | undefined,
): string {
  const message = readGitHubInvocationMessage(event);
  if (filter === undefined) return message;
  const contains = readStringFilter(filter, "contains");
  if (contains === undefined) return message;
  const index = message.indexOf(contains);
  return index === -1 ? message : message.slice(index);
}

export function readGitHubMention(
  event: NormalizedGitHubEvent,
  filter: TriggerFilter | undefined,
): string | undefined {
  const message = readGitHubInvocationMessage(event);
  const candidate = filter?.pattern ?? filter?.contains;
  return candidate !== undefined && message.includes(candidate) ? candidate : undefined;
}

export function matchTriggers(
  config: { triggers: readonly MatchedTriggerDefinition[]; unfiltered?: true | undefined },
  event: NormalizedGitHubEvent,
  connectionId?: string | null,
  appSlug?: string,
): MatchedTriggerEvent[] {
  const classified = classifyGitHubEvent(event);
  // A workflow run is only offered once completed, under its semantic name. The raw name would
  // start runs for every queued and in-progress delivery.
  const rawName = event.type === "workflow_run" ? undefined : `github.${event.type}`;
  const eventNames = new Set([rawName, classified.semanticEvent]);
  const matches: MatchedTriggerEvent[] = [];

  for (const trigger of config.triggers) {
    if (!eventNames.has(trigger.on)) continue;
    if (
      config.unfiltered !== true &&
      (!matchesFilter(classified, trigger.filters, event, connectionId) ||
        isOwnReviewActivity(trigger, classified, appSlug))
    ) {
      continue;
    }

    matches.push({ event, trigger });
  }

  return matches;
}

export function matchGitHubInvocations(
  configuration: { triggers: readonly CompiledTrigger[] },
  event: NormalizedGitHubEvent,
  route: Pick<ExternalTrigger, "source" | "connectionId" | "unfiltered">,
  appSlug?: string,
) {
  const sourceNames = new Set([route.source, classifyGitHubEvent(event).semanticEvent]);
  if (!configuration.triggers.some((trigger) => sourceNames.has(trigger.on))) {
    return "no_trigger_for_source" as const;
  }
  const matches: { triggerName: string; invocation: InvocationParseResult }[] = [];
  const { connectionId, unfiltered } = route;
  const config = { triggers: configuration.triggers, unfiltered };
  const candidates = matchTriggers(config, event, connectionId, appSlug);
  for (const { trigger } of candidates) {
    const compiled = configuration.triggers.find((candidate) => candidate.name === trigger.name);
    if (compiled === undefined) throw new Error(`compiled trigger not found: ${trigger.name}`);
    const invocation = parseInvocation(
      readGitHubInvocationMessage(event),
      compiled.inputs,
      readGitHubMention(event, compiled.filters),
      readGitHubInvocationParserMessage(event, compiled.filters),
    );
    if (
      unfiltered !== true &&
      invocation.status === "accepted" &&
      !matchesInputFilters(invocation.inputs, compiled.filters?.inputs)
    )
      continue;
    matches.push({ triggerName: trigger.name, invocation });
  }
  return matches.length === 0 ? ("trigger_filters_rejected" as const) : matches;
}

function matchesFilter(
  classified: ReturnType<typeof classifyGitHubEvent>,
  filter: TriggerFilter | undefined,
  event: NormalizedGitHubEvent,
  connectionId?: string | null,
): boolean {
  if (filter === undefined) {
    return false;
  }

  if (filter.from_users === undefined || filter.from_users.length === 0) {
    return false;
  }

  if (!matchesRoute(filter, event, connectionId)) return false;

  if (!matchesText(classified.text, filter)) {
    return false;
  }

  if (!filter.from_users.includes("*") && !filter.from_users.includes(classified.actor)) {
    return false;
  }

  return (
    matchesSubject(classified, filter) &&
    matchesWorkflowRun(filter, event) &&
    matchesReviewState(filter, event)
  );
}

/** Which pull request or issue it is about: the one named by number, carrying the labels. */
function matchesSubject(
  classified: ReturnType<typeof classifyGitHubEvent>,
  filter: TriggerFilter,
): boolean {
  if (filter.number !== undefined && classified.item?.number !== filter.number) return false;
  return matchesLabels(classified, filter);
}

function matchesReviewState(filter: TriggerFilter, event: NormalizedGitHubEvent): boolean {
  if (filter.review_states === undefined) return true;
  const state = readReview(event)?.state;
  return state !== undefined && filter.review_states.includes(state);
}

const REVIEW_EVENTS: ReadonlySet<string> = new Set([
  "github.pull_request_review_submitted",
  "github.pull_request_review_comment_created",
]);

/**
 * An agent that answers a review raises the same events again. Its replies come from the pull
 * request's author or from the Hub's own App, so "*" covers neither. Naming the login does.
 */
function isOwnReviewActivity(
  trigger: MatchedTriggerDefinition,
  { actor, item }: ReturnType<typeof classifyGitHubEvent>,
  appSlug: string | undefined,
): boolean {
  if (!REVIEW_EVENTS.has(trigger.on) || trigger.filters?.from_users?.includes(actor)) return false;
  return actor === item?.author?.login || (appSlug !== undefined && actor === `${appSlug}[bot]`);
}

function matchesWorkflowRun(filter: TriggerFilter, event: NormalizedGitHubEvent): boolean {
  if (event.type !== "workflow_run") return true;
  const run = readWorkflowRun(event);
  if (run === undefined) return false;
  // Anyone can open a pull request from a fork, so "*" does not cover one. Name the sender.
  const actor = classifyGitHubEvent(event).actor;
  if (isForkRun(run, event.repositoryId) && !filter.from_users?.includes(actor)) return false;
  return matchesRunFilters(filter, run);
}

function matchesRunFilters(filter: TriggerFilter, run: GitHubWorkflowRun): boolean {
  if (!filter.conclusions?.some((conclusion) => conclusion === run.conclusion)) return false;
  if (filter.branches && !filter.branches.includes(run.head_branch ?? "")) return false;
  return !filter.workflows || filter.workflows.includes(run.name);
}

function matchesRoute(
  filter: TriggerFilter,
  event: NormalizedGitHubEvent,
  connectionId?: string | null,
): boolean {
  if (filter.connectionId !== undefined && filter.connectionId !== connectionId) {
    return false;
  }

  const repo = filter["repo"];
  if (typeof repo === "string" && repo !== event.repo) {
    return false;
  }

  const resourceId = filter["resourceId"];
  if (typeof resourceId === "string" && resourceId !== String(event.repositoryId)) {
    return false;
  }

  return true;
}

function matchesLabels(
  classified: ReturnType<typeof classifyGitHubEvent>,
  filter: TriggerFilter,
): boolean {
  const label = readStringFilter(filter, "label");
  if (label !== undefined && !sameLabel(label, classified.changedLabel)) {
    return false;
  }

  const labels = filter.labels;
  if (
    labels !== undefined &&
    !labels.every((labelName) => classified.labels.some((current) => sameLabel(labelName, current)))
  ) {
    return false;
  }

  return true;
}

function matchesText(text: string, filter: TriggerFilter): boolean {
  const pattern = readStringFilter(filter, "pattern");
  if (pattern !== undefined && !text.startsWith(pattern)) return false;
  const contains = readStringFilter(filter, "contains");
  if (contains !== undefined && !text.includes(contains)) return false;
  const excluded = readStringFilter(filter, "exclude_contains");
  return excluded === undefined || !text.includes(excluded);
}

function readStringFilter(
  filter: TriggerFilter,
  key: "pattern" | "contains" | "exclude_contains" | "label",
): string | undefined {
  const value = filter[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function sameLabel(expected: string, actual: string | undefined): boolean {
  return (
    actual !== undefined &&
    expected.localeCompare(actual, undefined, { sensitivity: "accent" }) === 0
  );
}
