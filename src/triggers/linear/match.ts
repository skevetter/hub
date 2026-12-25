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
import { matchesInputFilters, parseInvocation, type InvocationParseResult } from "../invocation.js";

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
  config: { triggers: readonly MatchedTriggerDefinition[]; unfiltered?: true | undefined },
  event: NormalizedLinearEvent,
  connectionId?: string | null,
  appUserId?: string,
): MatchedLinearTrigger[] {
  if (isPaseoAppAuthor(event, { appUserId })) return [];
  return config.triggers.flatMap((trigger) => {
    if (!matchesLinearEvent(trigger.on, event, appUserId)) return [];
    if (config.unfiltered !== true && !matchesTriggerFilter(trigger, event, connectionId))
      return [];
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
  configuration: { triggers: readonly CompiledTrigger[]; unfiltered?: true | undefined },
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
    if (
      configuration.unfiltered !== true &&
      invocation.status === "accepted" &&
      !matchesInputFilters(invocation.inputs, compiled.filters?.inputs)
    )
      continue;
    matches.push({ triggerName: trigger.name, invocation });
  }
  return matches;
}

export function matchesIssueScope(
  issue: NormalizedLinearIssue,
  filter: TriggerFilter | undefined,
  connectionId?: string | null,
): boolean {
  if (filter === undefined) return false;
  if (filter.connectionId !== undefined && filter.connectionId !== connectionId) return false;
  if (filter.project !== undefined && filter.project !== issue.projectId) return false;
  if (filter.states !== undefined && !matchesOptionalId(filter.states, issue.stateId)) return false;
  if (filter.assignees !== undefined && !matchesOptionalId(filter.assignees, issue.assigneeId)) {
    return false;
  }
  return matchesIssueLabels(issue, filter);
}

function matchesIssueLabels(issue: NormalizedLinearIssue, filter: TriggerFilter): boolean {
  if (
    filter.labels !== undefined &&
    !filter.labels.every((label) => issue.labelIds.includes(label))
  ) {
    return false;
  }
  if (
    filter.exclude_labels !== undefined &&
    filter.exclude_labels.some((label) => issue.labelIds.includes(label))
  ) {
    return false;
  }
  return true;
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

function matchesTriggerFilter(
  trigger: MatchedTriggerDefinition,
  event: NormalizedLinearEvent,
  connectionId?: string | null,
): boolean {
  if (trigger.on === "linear.issue_entered_scope") {
    return (
      event.type === "issue" &&
      enteredConfiguredScope(event, trigger.filters, connectionId) &&
      matchesActorIfPresent(event, trigger.filters?.from_users)
    );
  }
  const issue = event.issue;
  if (issue === null || !matchesIssueScope(issue, trigger.filters, connectionId)) return false;
  if (!matchesActor(event, trigger.filters?.from_users)) return false;
  return event.type !== "comment" || matchesCommentText(event, trigger.filters);
}

/** The filter-specific edge check, separated to keep the generic event selection readable. */
function enteredConfiguredScope(
  event: NormalizedLinearIssueEvent,
  filter: TriggerFilter | undefined,
  connectionId?: string | null,
): boolean {
  if (!matchesIssueScope(event.issue, filter, connectionId)) return false;
  if (event.action === "create") return true;
  if (event.action !== "update") return false;
  return !matchesIssueScope(previousIssue(event), filter, connectionId);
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

function matchesActorIfPresent(
  event: NormalizedLinearEvent,
  allowed: readonly string[] | undefined,
): boolean {
  return allowed === undefined || allowed.length === 0 || matchesActor(event, allowed);
}

function matchesActor(
  event: NormalizedLinearEvent,
  allowed: readonly string[] | undefined,
): boolean {
  if (allowed === undefined || allowed.length === 0 || event.actor === null) return false;
  return allowed.includes(event.actor.id);
}

function matchesOptionalId(allowed: readonly string[], value: string | null): boolean {
  return value !== null && allowed.includes(value);
}

function matchesCommentText(
  event: NormalizedLinearCommentEvent,
  filter: TriggerFilter | undefined,
): boolean {
  const pattern = filter?.pattern;
  if (pattern !== undefined && !event.comment.body.startsWith(pattern)) return false;
  const contains = filter?.contains;
  return contains === undefined || event.comment.body.includes(contains);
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
