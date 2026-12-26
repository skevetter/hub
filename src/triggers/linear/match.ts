import type {
  CompiledTriggerConfig as CompiledTrigger,
  TriggerFilter,
} from "../../config/index.js";
import type {
  NormalizedLinearCommentEvent,
  NormalizedLinearEvent,
  NormalizedLinearIssue,
  NormalizedLinearIssueEvent,
} from "./events.js";

import { eventDefinition, isEditorEvent } from "../configuration/events.js";
import { connectionMiss, either, firstMiss } from "../filter-miss.js";
import { inputFilterMiss, parseInvocation, type InvocationParseResult } from "../invocation.js";

type MatchedTriggerDefinition = Pick<CompiledTrigger, "name" | "on" | "filters">;

export interface MatchedLinearTrigger {
  event: NormalizedLinearEvent;
  trigger: MatchedTriggerDefinition;
}

/**
 * Preserve a comment as the prompt while handing its input parser the text after its command
 * marker. A command `pattern` is consumed only at a boundary; a `contains` marker is then found
 * in the remaining tail. Input-shaped markers such as `repo=hub` remain in the parser text.
 */
export function readLinearCommentInvocationParserMessage(
  event: NormalizedLinearCommentEvent,
  filter: TriggerFilter | undefined,
): string {
  const body = event.comment.body;
  const pattern = readCommentTextFilter(filter, "pattern");
  const contains = readCommentTextFilter(filter, "contains");

  const consumedPatternEnd = consumeLeadingLinearCommandMarker(body, pattern);
  if (pattern !== undefined && !pattern.includes("=") && consumedPatternEnd === undefined) {
    return body;
  }
  if (consumedPatternEnd !== undefined) {
    return parserMessageAfterPattern(body, contains, consumedPatternEnd);
  }
  if (contains === undefined) return body;
  const containsIndex = findBoundaryDelimitedMarker(body, contains);
  if (containsIndex === undefined) return body;

  const parserMessage = parserMessageAfterContains(body, containsIndex, contains);
  return isLeadingInputShapedPattern(body, pattern) && containsIndex > 0
    ? `${pattern} ${parserMessage}`
    : parserMessage;
}

function parserMessageAfterPattern(
  body: string,
  contains: string | undefined,
  consumedPatternEnd: number,
): string {
  if (contains === undefined) return body.slice(skipLeadingWhitespace(body, consumedPatternEnd));
  const overlappingContainsEnd = findOverlappingContainsEnd(body, contains, consumedPatternEnd);
  if (overlappingContainsEnd !== undefined) {
    return contains.includes("=")
      ? body.slice(skipLeadingWhitespace(body, consumedPatternEnd))
      : body.slice(overlappingContainsEnd).trimStart();
  }

  const parserStart = skipLeadingWhitespace(body, consumedPatternEnd);
  const containsIndex = findBoundaryDelimitedMarker(body, contains, parserStart);
  return containsIndex === undefined
    ? body.slice(parserStart)
    : parserMessageAfterContains(body, containsIndex, contains);
}

/**
 * Match Linear's entity-level webhooks onto the small set of workflow-facing events. A scope
 * transition is edge-triggered: an eligible issue creates one run when it enters scope rather
 * than another run for every later title, estimate, or description update.
 */
export function matchLinearTriggers(
  config: {
    triggers: readonly MatchedTriggerDefinition[];
    unfiltered?: true | undefined;
    onFiltered?: ((reason: string) => void) | undefined;
  },
  event: NormalizedLinearEvent,
  connectionId?: string | null,
  appUserId?: string,
): MatchedLinearTrigger[] {
  if (isPaseoAppAuthor(event, { appUserId })) return [];
  return config.triggers.flatMap((trigger) => {
    if (!matchesLinearEvent(trigger.on, event, appUserId)) return [];
    if (config.unfiltered !== true) {
      const miss = filterMiss(trigger, event, connectionId);
      if (miss !== undefined) {
        config.onFiltered?.(miss);
        return [];
      }
    }
    return [{ event, trigger }];
  });
}

export function isPaseoAppAuthor(
  event: NormalizedLinearEvent,
  connection: { appUserId: string | undefined } | undefined,
): boolean {
  return (
    event.type === "comment" && event.actor !== null && event.actor.id === connection?.appUserId
  );
}

export function hasLinearSourceTrigger(
  triggers: readonly { on: string }[],
  source: string,
): boolean {
  return triggers.some(({ on }) => {
    if (!isEditorEvent(on)) return false;
    const definition = eventDefinition(on);
    return definition.provider === "linear" && definition.receiptSource === source;
  });
}

function promptForEvent(event: NormalizedLinearEvent): string {
  if (event.type === "comment") return event.comment.body;
  return event.issue.description === null
    ? event.issue.title
    : `${event.issue.title}\n\n${event.issue.description}`;
}

export function linearInvocationUsesAppUser(event: NormalizedLinearEvent): boolean {
  return (
    event.type === "issue" &&
    event.issue.delegateId != null &&
    Object.hasOwn(event.updatedFrom, "delegateId")
  );
}

export function matchLinearInvocations(
  configuration: {
    triggers: readonly CompiledTrigger[];
    unfiltered?: true | undefined;
    onFiltered?: ((reason: string) => void) | undefined;
  },
  event: NormalizedLinearEvent,
  connectionId?: string | null,
  appUserId?: string,
) {
  const matches: { triggerName: string; invocation: InvocationParseResult }[] = [];
  const candidates = matchLinearTriggers(configuration, event, connectionId, appUserId);
  for (const { trigger } of candidates) {
    const compiled = configuration.triggers.find((candidate) => candidate.name === trigger.name);
    if (compiled === undefined) throw new Error(`compiled trigger not found: ${trigger.name}`);
    if (event.issue === null) continue;
    const prompt = promptForEvent(event);
    const invocation = parseInvocation(
      prompt,
      compiled.inputs,
      undefined,
      event.type === "comment"
        ? readLinearCommentInvocationParserMessage(event, compiled.filters)
        : prompt,
    );
    if (configuration.unfiltered !== true && invocation.status === "accepted") {
      const miss = inputFilterMiss(invocation.inputs, compiled.filters?.inputs);
      if (miss !== undefined) {
        configuration.onFiltered?.(miss);
        continue;
      }
    }
    matches.push({ triggerName: trigger.name, invocation });
  }
  return matches;
}

export function matchesIssueScope(
  issue: NormalizedLinearIssue,
  filter: TriggerFilter | undefined,
  connectionId?: string | null,
): boolean {
  return issueScopeMiss(issue, filter, connectionId) === undefined;
}

function issueScopeMiss(
  issue: NormalizedLinearIssue,
  filter: TriggerFilter | undefined,
  connectionId?: string | null,
): string | undefined {
  if (filter === undefined) return "This trigger allows no user";
  const { project, states, assignees } = filter;
  return firstMiss([
    () => connectionMiss(filter.connectionId, connectionId),
    () =>
      project === undefined || project === issue.projectId
        ? undefined
        : `Project is ${issue.projectId ?? "none"}; this trigger watches ${project}`,
    () => oneOfMiss("State", states, issue.stateId),
    () => oneOfMiss("Assignee", assignees, issue.assigneeId),
    () => issueLabelsMiss(issue, filter),
  ]);
}

function oneOfMiss(
  noun: string,
  allowed: readonly string[] | undefined,
  value: string | null,
): string | undefined {
  return allowed === undefined || (value !== null && allowed.includes(value))
    ? undefined
    : `${noun} is ${value ?? "none"}; this trigger wants ${either(allowed)}`;
}

function issueLabelsMiss(issue: NormalizedLinearIssue, filter: TriggerFilter): string | undefined {
  const missing = filter.labels?.find((label) => !issue.labelIds.includes(label));
  if (missing !== undefined) return `Issue does not have label ${missing}`;
  const excluded = filter.exclude_labels?.find((label) => issue.labelIds.includes(label));
  return excluded === undefined
    ? undefined
    : `Issue has label ${excluded}, which this trigger excludes`;
}

function matchesLinearEvent(
  eventName: string,
  event: NormalizedLinearEvent,
  appUserId: string | undefined,
): boolean {
  if (eventName === "linear.issue_entered_scope") {
    return event.type === "issue" && (event.action === "create" || event.action === "update");
  }
  if (eventName === "linear.issue_assigned") {
    return event.type === "issue" && event.action === "update" && isNewAssignment(event, appUserId);
  }
  return (
    eventName === "linear.comment_created" && event.type === "comment" && event.action === "create"
  );
}

function isNewAssignment(
  event: NormalizedLinearIssueEvent,
  appUserId: string | undefined,
): boolean {
  return (
    (event.issue.assigneeId !== null && Object.hasOwn(event.updatedFrom, "assigneeId")) ||
    (appUserId !== undefined &&
      event.issue.delegateId === appUserId &&
      Object.hasOwn(event.updatedFrom, "delegateId") &&
      event.updatedFrom.delegateId !== appUserId)
  );
}

function filterMiss(
  trigger: MatchedTriggerDefinition,
  event: NormalizedLinearEvent,
  connectionId?: string | null,
): string | undefined {
  if (trigger.on === "linear.issue_entered_scope") {
    if (event.type !== "issue") return "The event is not about an issue";
    return (
      enteredScopeMiss(event, trigger.filters, connectionId) ??
      actorIfPresentMiss(event, trigger.filters?.from_users)
    );
  }
  const issue = event.issue;
  if (issue === null) return "Hub could not read the issue the event is about";
  return firstMiss([
    () => issueScopeMiss(issue, trigger.filters, connectionId),
    () => actorMiss(event, trigger.filters?.from_users),
    () => (event.type === "comment" ? commentTextMiss(event, trigger.filters) : undefined),
  ]);
}

/** The filter-specific edge check, separated to keep the generic event selection readable. */
function enteredScopeMiss(
  event: NormalizedLinearIssueEvent,
  filter: TriggerFilter | undefined,
  connectionId?: string | null,
): string | undefined {
  const miss = issueScopeMiss(event.issue, filter, connectionId);
  if (miss !== undefined || event.action === "create") return miss;
  return event.action === "update" && !matchesIssueScope(previousIssue(event), filter, connectionId)
    ? undefined
    : "Issue was already in this trigger's scope";
}

function previousIssue(event: NormalizedLinearIssueEvent): NormalizedLinearIssue {
  return {
    ...event.issue,
    ...(Object.hasOwn(event.updatedFrom, "projectId")
      ? { projectId: event.updatedFrom.projectId ?? null }
      : {}),
    ...(Object.hasOwn(event.updatedFrom, "stateId")
      ? { stateId: event.updatedFrom.stateId ?? null }
      : {}),
    ...(Object.hasOwn(event.updatedFrom, "assigneeId")
      ? { assigneeId: event.updatedFrom.assigneeId ?? null }
      : {}),
    ...(Object.hasOwn(event.updatedFrom, "labelIds")
      ? { labelIds: event.updatedFrom.labelIds ?? [] }
      : {}),
  };
}

function actorIfPresentMiss(
  event: NormalizedLinearEvent,
  allowed: readonly string[] | undefined,
): string | undefined {
  return allowed === undefined || allowed.length === 0 ? undefined : actorMiss(event, allowed);
}

function actorMiss(
  event: NormalizedLinearEvent,
  allowed: readonly string[] | undefined,
): string | undefined {
  const { actor } = event;
  // Linear names people by ID here, so "*" allows nobody and is not passed on as a wildcard.
  if (allowed === undefined || allowed.length === 0) return "This trigger allows no user";
  if (actor !== null && allowed.includes(actor.id)) return undefined;
  return `Sender ${actor?.name ?? actor?.id ?? "unknown"} is not an allowed user`;
}

function commentTextMiss(
  event: NormalizedLinearCommentEvent,
  filter: TriggerFilter | undefined,
): string | undefined {
  const { pattern, contains } = filter ?? {};
  const { body } = event.comment;
  if (pattern !== undefined && !body.startsWith(pattern))
    return `Comment does not start with ${pattern}`;
  return contains === undefined || body.includes(contains)
    ? undefined
    : `Comment does not contain ${contains}`;
}

function consumeLeadingLinearCommandMarker(
  message: string,
  marker: string | undefined,
): number | undefined {
  if (marker === undefined || marker.includes("=") || !message.startsWith(marker)) {
    return undefined;
  }
  return hasTrailingMarkerBoundary(message, marker.length) ? marker.length : undefined;
}

function findOverlappingContainsEnd(
  message: string,
  marker: string,
  consumedPatternEnd: number,
): number | undefined {
  const markerIndex = findBoundaryDelimitedMarker(message, marker);
  if (markerIndex === undefined || markerIndex >= consumedPatternEnd) return undefined;
  return Math.max(consumedPatternEnd, markerIndex + marker.length);
}

function parserMessageAfterContains(message: string, markerIndex: number, marker: string): string {
  return marker.includes("=")
    ? message.slice(markerIndex)
    : message.slice(markerIndex + marker.length).trimStart();
}

function isLeadingInputShapedPattern(
  message: string,
  marker: string | undefined,
): marker is string {
  return (
    marker !== undefined &&
    marker.includes("=") &&
    message.startsWith(marker) &&
    hasTrailingMarkerBoundary(message, marker.length)
  );
}

function findBoundaryDelimitedMarker(
  message: string,
  marker: string,
  from = 0,
): number | undefined {
  let start = from;
  while (start < message.length) {
    const index = message.indexOf(marker, start);
    if (index === -1) return undefined;
    const before = message.at(index - 1);
    if (
      (index === 0 || (before !== undefined && /\s/u.test(before))) &&
      hasTrailingMarkerBoundary(message, index + marker.length)
    ) {
      return index;
    }
    start = index + marker.length;
  }
  return undefined;
}

function hasTrailingMarkerBoundary(message: string, end: number): boolean {
  const after = message.at(end);
  return after === undefined || /\s/u.test(after);
}

function skipLeadingWhitespace(message: string, from: number): number {
  let start = from;
  while (start < message.length && /\s/u.test(message[start] ?? "")) start += 1;
  return start;
}

function readCommentTextFilter(
  filter: TriggerFilter | undefined,
  key: "pattern" | "contains",
): string | undefined {
  const value = filter?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
