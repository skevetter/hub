import type {
  CompiledTriggerConfig as CompiledTrigger,
  TriggerFilter,
} from "../../config/index.js";
import type { NormalizedGitHubEvent } from "../../auth/github-events.js";
import { classifyGitHubEvent } from "./classification.js";
import { connectionMiss, either, firstMiss, senderMiss } from "../filter-miss.js";
import { readReview } from "./review.js";
import { isForkRun, readWorkflowRun, type GitHubWorkflowRun } from "./workflow-run.js";
import type { ExternalTrigger } from "../index.js";
import { inputFilterMiss, parseInvocation, type InvocationParseResult } from "../invocation.js";

type MatchedTriggerDefinition = Pick<CompiledTrigger, "name" | "on" | "filters">;

export interface MatchedTriggerEvent {
  event: NormalizedGitHubEvent;
  trigger: MatchedTriggerDefinition;
}

export function readGitHubInvocationMessage(event: NormalizedGitHubEvent): string {
  return classifyGitHubEvent(event).text;
}

function readGitHubInvocationParserMessage(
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

function readGitHubMention(
  event: NormalizedGitHubEvent,
  filter: TriggerFilter | undefined,
): string | undefined {
  const message = readGitHubInvocationMessage(event);
  const candidate = filter?.pattern ?? filter?.contains;
  return candidate !== undefined && message.includes(candidate) ? candidate : undefined;
}

export function matchTriggers(
  config: {
    triggers: readonly MatchedTriggerDefinition[];
    unfiltered?: true | undefined;
    onFiltered?: ((reason: string) => void) | undefined;
  },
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
    if (config.unfiltered !== true) {
      const miss =
        filterMiss(classified, trigger.filters, event, connectionId) ??
        ownReviewActivityMiss(trigger, classified, appSlug);
      if (miss !== undefined) {
        config.onFiltered?.(miss);
        continue;
      }
    }

    matches.push({ event, trigger });
  }

  return matches;
}

export function matchGitHubInvocations(
  configuration: { triggers: readonly CompiledTrigger[] },
  event: NormalizedGitHubEvent,
  route: Pick<ExternalTrigger, "source" | "connectionId" | "unfiltered" | "onFiltered">,
  appSlug?: string,
) {
  const sourceNames = new Set([route.source, classifyGitHubEvent(event).semanticEvent]);
  if (!configuration.triggers.some((trigger) => sourceNames.has(trigger.on))) {
    return "no_trigger_for_source" as const;
  }
  const matches: { triggerName: string; invocation: InvocationParseResult }[] = [];
  const { connectionId, unfiltered } = route;
  const config = { triggers: configuration.triggers, unfiltered, onFiltered: route.onFiltered };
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
    if (unfiltered !== true && invocation.status === "accepted") {
      const miss = inputFilterMiss(invocation.inputs, compiled.filters?.inputs);
      if (miss !== undefined) {
        route.onFiltered?.(miss);
        continue;
      }
    }
    matches.push({ triggerName: trigger.name, invocation });
  }
  return matches.length === 0 ? ("trigger_filters_rejected" as const) : matches;
}

type Classified = ReturnType<typeof classifyGitHubEvent>;

function filterMiss(
  classified: Classified,
  filter: TriggerFilter | undefined,
  event: NormalizedGitHubEvent,
  connectionId?: string | null,
): string | undefined {
  if (filter === undefined) return "This trigger allows no user";
  const { actor } = classified;
  return firstMiss([
    () => routeMiss(filter, event, connectionId),
    () => textMiss(classified.text, filter, event.type.includes("comment") ? "Comment" : "Text"),
    () => senderMiss(filter.from_users, [actor], actor),
    () => subjectMiss(classified, filter),
    () => workflowRunMiss(filter, event),
    () => reviewStateMiss(filter, event),
  ]);
}

/** Which pull request or issue it is about: the one named by number, carrying the labels. */
function subjectMiss(classified: Classified, filter: TriggerFilter): string | undefined {
  const number = classified.item?.number;
  if (filter.number !== undefined && number !== filter.number) {
    const actual = number === undefined || number === null ? "none" : `#${String(number)}`;
    return `Pull request or issue is ${actual}; this trigger wants #${String(filter.number)}`;
  }
  return labelMiss(classified, filter);
}

function reviewStateMiss(filter: TriggerFilter, event: NormalizedGitHubEvent): string | undefined {
  if (filter.review_states === undefined) return undefined;
  const state = readReview(event)?.state;
  return state !== undefined && filter.review_states.includes(state)
    ? undefined
    : `Review is ${state ?? "not a review"}; this trigger wants ${either(filter.review_states)}`;
}

const REVIEW_EVENTS: ReadonlySet<string> = new Set([
  "github.pull_request_review_submitted",
  "github.pull_request_review_comment_created",
]);

/**
 * An agent that answers a review raises the same events again. Its replies come from the pull
 * request's author or from the Hub's own App, so "*" covers neither. Naming the login does.
 */
function ownReviewActivityMiss(
  trigger: MatchedTriggerDefinition,
  { actor, item }: Classified,
  appSlug: string | undefined,
): string | undefined {
  if (!REVIEW_EVENTS.has(trigger.on) || trigger.filters?.from_users?.includes(actor))
    return undefined;
  const own =
    actor === item?.author?.login || (appSlug !== undefined && actor === `${appSlug}[bot]`);
  return own
    ? `Sender ${actor} is the pull request's author or Hub's own App, which "*" does not cover`
    : undefined;
}

function workflowRunMiss(filter: TriggerFilter, event: NormalizedGitHubEvent): string | undefined {
  if (event.type !== "workflow_run") return undefined;
  const run = readWorkflowRun(event);
  if (run === undefined) return "Hub could not read the workflow run";
  // Anyone can open a pull request from a fork, so "*" does not cover one. Name the sender.
  const actor = classifyGitHubEvent(event).actor;
  if (isForkRun(run, event.repositoryId) && !filter.from_users?.includes(actor))
    return `The run is from a fork, and sender ${actor} is not named in the allowed users`;
  return runFiltersMiss(filter, run);
}

function runFiltersMiss(filter: TriggerFilter, run: GitHubWorkflowRun): string | undefined {
  const { branches, workflows } = filter;
  const conclusion = conclusionMiss(filter.conclusions, run.conclusion);
  if (conclusion !== undefined) return conclusion;
  if (branches && !branches.includes(run.head_branch ?? ""))
    return `Branch is ${run.head_branch ?? "none"}; this trigger wants ${either(branches)}`;
  return !workflows || workflows.includes(run.name)
    ? undefined
    : `Workflow is ${run.name}; this trigger wants ${either(workflows)}`;
}

function conclusionMiss(
  wanted: TriggerFilter["conclusions"],
  actual: GitHubWorkflowRun["conclusion"],
): string | undefined {
  if (wanted?.some((conclusion) => conclusion === actual)) return undefined;
  const listed = wanted === undefined ? "a listed conclusion" : either(wanted);
  return `Conclusion is ${actual ?? "none"}; this trigger wants ${listed}`;
}

function routeMiss(
  filter: TriggerFilter,
  event: NormalizedGitHubEvent,
  connectionId?: string | null,
): string | undefined {
  const connection = connectionMiss(filter.connectionId, connectionId);
  if (connection !== undefined) return connection;
  const repo = filter["repo"];
  if (typeof repo === "string" && repo !== event.repo)
    return `Repository is ${event.repo}; this trigger watches ${repo}`;
  const resourceId = filter["resourceId"];
  return typeof resourceId === "string" && resourceId !== String(event.repositoryId)
    ? `Repository is ${event.repo}, which is not the one this trigger watches`
    : undefined;
}

function labelMiss(classified: Classified, filter: TriggerFilter): string | undefined {
  const label = readStringFilter(filter, "label");
  if (label !== undefined && !sameLabel(label, classified.changedLabel))
    return `Label is ${classified.changedLabel ?? "none"}; this trigger wants ${label}`;
  const missing = filter.labels?.find(
    (wanted) => !classified.labels.some((current) => sameLabel(wanted, current)),
  );
  if (missing === undefined) return undefined;
  const carried = classified.labels.length === 0 ? "none" : classified.labels.join(", ");
  return `Labels are ${carried}; this trigger wants ${missing}`;
}

function textMiss(text: string, filter: TriggerFilter, noun: string): string | undefined {
  const pattern = readStringFilter(filter, "pattern");
  if (pattern !== undefined && !text.startsWith(pattern))
    return `${noun} does not start with ${pattern}`;
  const contains = readStringFilter(filter, "contains");
  if (contains !== undefined && !text.includes(contains))
    return `${noun} does not contain ${contains}`;
  const excluded = readStringFilter(filter, "exclude_contains");
  return excluded === undefined || !text.includes(excluded)
    ? undefined
    : `${noun} contains ${excluded}, which this trigger excludes`;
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
