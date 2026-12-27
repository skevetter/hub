import { dollars } from "../../config/limits.js";
import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseDocument,
  visit,
  type Document,
  type Node,
} from "yaml";

import { recurrenceSummary } from "../schedule/recurrence.js";
import { eventDefinition, isEditorEvent, type QualifierDefinition } from "./events.js";
import {
  isRequestStep,
  isNotifyStep,
  type TriggerRequestStep,
  type TriggerNotifyStep,
  type TriggerWaitStep,
  isScriptStep,
  isWaitStep,
  TriggerDocumentSchema,
  type TriggerDocument,
  type TriggerStep,
} from "./schema.js";
import { normalizeSteps, targetDaemonLabel } from "./steps.js";

const alternatives = new Intl.ListFormat("en", { type: "disjunction" });
const together = new Intl.ListFormat("en", { type: "conjunction" });

const EVENTS: Readonly<Record<string, string>> = {
  "github.issue_created": "a GitHub issue is opened",
  "github.pull_request_created": "a GitHub pull request is opened",
  "github.pull_request_ready_for_review": "a GitHub pull request is marked ready for review",
  "github.pull_request_synchronized": "new commits are pushed to a GitHub pull request",
  "github.issue_comment_created": "a comment is added to a GitHub issue",
  "github.pull_request_comment_created": "a comment is added to a GitHub pull request",
  "github.issue_comment": "a GitHub issue or pull request comment event arrives",
  "github.issue_label_added": "a label is added to a GitHub issue",
  "github.pull_request_label_added": "a label is added to a GitHub pull request",
  "github.issues": "a GitHub issue event arrives",
  "github.pull_request": "a GitHub pull request event arrives",
  "github.pull_request_review": "a GitHub pull request review event arrives",
  "github.pull_request_review_comment": "a GitHub review comment event arrives",
  "github.push": "GitHub receives a push",
  "github.pull_request_review_submitted": "a GitHub pull request review is submitted",
  "github.pull_request_review_comment_created": "a comment is added to a GitHub pull request diff",
  "github.workflow_run_completed": "a GitHub Actions workflow finishes",
  "linear.issue_assigned": "a Linear issue is assigned or delegated to the Hub app",
  "linear.issue_entered_scope": "a Linear issue enters the configured scope",
  "linear.comment_created": "a comment is added to a Linear issue",
  "github.notification": "a GitHub notification arrives",
  "configured.event": "the configured event arrives",
  "manual.run": "a manual or webhook request arrives",
  "schedule.tick": "a scheduled run is due",
  "slack.mention": "the app is mentioned in Slack",
  "discord.mention": "the bot is mentioned in Discord",
};

export function triggerEventClause(event: string): string {
  return (
    EVENTS[event] ??
    `a ${isEditorEvent(event) ? eventDefinition(event).label : event} event arrives`
  );
}

type Literal = (path: readonly (string | number)[]) => boolean;

export function describeTrigger(
  document: TriggerDocument,
  literal: Literal = () => true,
  namedCallers = true,
): string {
  const eligible: string[] = [];
  const blocked: string[] = [];
  for (const [event, definition] of Object.entries(document.on)) {
    const clause = describeEvent(event, definition, { literal, namedCallers });
    (clause.blocked ? blocked : eligible).push(clause.text);
  }
  if (eligible.length === 0) return `${joinClauses(blocked)}.`;
  const { target, steps, shorthand } = normalizeSteps(document);
  const daemon = literal([...(shorthand ? ["run"] : []), "target", "daemon"])
    ? `daemon ${targetDaemonLabel(target)}`
    : "the configured daemon";
  const action = describeSteps(steps, literal, shorthand);
  const excluded = blocked.length === 0 ? "" : `, while ${lowerFirst(joinClauses(blocked))}`;
  return `${joinClauses(eligible)}, run ${action} on ${daemon}${excluded}.${runSettingsClause(document, literal)}${replyClause(document, literal)}${limitsClause(document, literal)}`;
}

function replyClause(document: TriggerDocument, literal: Literal): string {
  return document.reply_message === true && literal(["reply_message"])
    ? " Post the agent's final reply on the source Linear issue after a successful run."
    : "";
}

function limitsClause({ limits }: TriggerDocument, literal: Literal): string {
  if (limits === undefined || !literal(["limits"])) return "";
  const daily = [
    ...(limits.daily_cost_usd === undefined ? [] : [dollars(limits.daily_cost_usd)]),
    ...(limits.daily_runs === undefined ? [] : [`${String(limits.daily_runs)} runs`]),
  ];
  const parts = [
    ...(daily.length === 0 ? [] : [`stops after ${daily.join(" or ")} in 24 hours`]),
    ...(limits.run_cost_usd === undefined
      ? []
      : [`stops a run at ${dollars(limits.run_cost_usd)}`]),
    ...(limits.consecutive_failures === undefined
      ? []
      : [`pauses after ${String(limits.consecutive_failures)} failures in a row`]),
  ];
  return ` It ${parts.join("; ")}.`;
}

function describeEvent(
  event: string,
  definition: TriggerDocument["on"][string],
  { literal, namedCallers }: { literal: Literal; namedCallers: boolean },
): { blocked: boolean; text: string } {
  const path = ["on", event];
  if (!literal(path)) return { blocked: false, text: "When a configured event arrives" };

  const filterPath = [...path, "filters"];
  const entries = Object.entries(definition.filters ?? {});
  const direct = entries.filter(([key]) => literal([...filterPath, key]));
  const filters: Filters = Object.fromEntries(direct);
  const reason = blockedReason(event, definition.filters ?? {});
  if (reason !== undefined) return { blocked: true, text: reason };
  if (!namedCallers) delete filters.from_users;

  const text =
    event === "schedule.tick" && definition.recurrence !== undefined
      ? describeSchedule(definition.recurrence, literal([...path, "recurrence"]))
      : describeEventClause(event, definition, filters, direct.length < entries.length);
  return { blocked: false, text };
}

function describeEventClause(
  event: string,
  definition: TriggerDocument["on"][string],
  filters: Filters,
  opaque: boolean,
): string {
  const suffix = opaque ? " with additional configured filters" : "";
  return `When ${triggerEventClause(event)}${describeFilters(event, filters, Boolean(definition.filters?.pattern))}${suffix}`;
}

function lowerFirst(value: string): string {
  return value.charAt(0).toLowerCase() + value.slice(1);
}

function joinClauses(clauses: string[]): string {
  return alternatives.format(
    clauses.map((clause, index) => (index === 0 ? clause : lowerFirst(clause))),
  );
}

function describeSchedule(
  recurrence: NonNullable<TriggerDocument["on"][string]["recurrence"]>,
  literal: boolean,
): string {
  if (!literal) return "On the configured schedule";
  const schedule = recurrenceSummary(recurrence);
  return schedule.startsWith("Every")
    ? schedule
    : `On the configured schedule in ${recurrence.timezone}`;
}

function describeSteps(
  steps: readonly TriggerStep[],
  literal: Literal,
  shorthand: boolean,
): string {
  const [only] = steps;
  if (steps.length === 1 && only !== undefined) {
    const action = describeAction(only, literal, shorthand ? ["run"] : ["steps", 0]);
    const retry = retryOf(only);
    return retry === undefined ? action : `${action}, retried ${times(retry.max)}`;
  }
  const names = steps.map((step, index) =>
    literal(["steps", index, "id"]) ? step.id : `step ${String(index + 1)}`,
  );
  const loops = steps.flatMap((step, index) => {
    if (step.repeat === undefined) return [];
    const from = steps.findIndex((candidate) => candidate.id === step.repeat?.from);
    const range =
      from === index ? names[index] : `${names[from] ?? "an earlier step"} to ${names[index]}`;
    return [`, repeating ${range} up to ${String(step.repeat.max)} times`];
  });
  const retries = steps.flatMap((step, index) => {
    const retry = retryOf(step);
    return retry === undefined ? [] : [`, retrying ${names[index]} ${times(retry.max)}`];
  });
  const access = names.filter((_, index) => {
    const step = steps[index];
    return step !== undefined && isRequestStep(step) && step.github !== undefined;
  });
  const scoped =
    access.length === 0 ? "" : `, with scoped GitHub access for ${together.format(access)}`;
  const extra = [...loops, ...retries].join("");
  return `${String(steps.length)} steps (${together.format(names)})${scoped}${extra}`;
}

function retryOf(step: TriggerStep) {
  return "retry" in step ? step.retry : undefined;
}

function times(max: number): string {
  return max === 1 ? "once" : `up to ${String(max)} times`;
}

/** A step where Hub itself sends something, or holds the run. */
function describeHubStep(step: TriggerRequestStep | TriggerNotifyStep | TriggerWaitStep): string {
  if (isNotifyStep(step)) return "a notification";
  if (isRequestStep(step)) {
    return step.github === undefined
      ? "an HTTP request"
      : "an HTTP request with scoped GitHub access";
  }
  if (step.wait.delay !== undefined) return "a delay";
  return step.wait.approval === undefined ? "a wait for CI" : "an approval";
}

function describeAction(
  step: TriggerStep,
  literal: Literal,
  path: readonly (string | number)[],
): string {
  if (isScriptStep(step)) return "a script";
  if (isRequestStep(step) || isNotifyStep(step) || isWaitStep(step)) return describeHubStep(step);
  if ("choices" in step.agent || !literal([...path, "agent", "provider"])) {
    return "the selected agent";
  }
  const { provider, model } = step.agent;
  if (model === undefined || !literal([...path, "agent", "model"])) return provider;
  return `${provider}/${model}`;
}

function blockedReason(event: string, filters: NonNullable<Filters>): string | undefined {
  if (event === "manual.run" && filters.from_users?.length === 0) {
    return "For manual and webhook requests, no callers can run this trigger";
  }
  if (filters.channels?.length === 0) {
    if (event === "slack.mention") return "For Slack mentions, no channels can match";
    if (event === "discord.mention") return "For Discord mentions, no channels can match";
  }
  return blockedPushReason(event, filters);
}

function blockedPushReason(event: string, filters: NonNullable<Filters>): string | undefined {
  return event === "github.push" && filters.from_users && !filters.from_users.includes("*")
    ? "A named sender filter cannot match because push events carry no sender"
    : undefined;
}

type Filters = TriggerDocument["on"][string]["filters"];

function describeFilters(event: string, filters: Filters, hasPattern: boolean): string {
  if (filters === undefined || !isEditorEvent(event)) return "";
  const definition = eventDefinition(event);
  const prefixCommand = definition.provider === "slack" || definition.provider === "discord";
  const names = filters.from_users ?? [];
  const clauses: string[] = [];
  const audience = describeAudience(definition, names);
  if (audience !== undefined) clauses.push(audience);
  for (const qualifier of definition.qualifiers) {
    const clause = describeFilter(qualifier, filters, prefixCommand, hasPattern);
    if (clause !== undefined) clauses.push(clause);
  }
  // One "with" after another runs together unless a comma sets them apart.
  return clauses
    .map((clause, index) =>
      clause.startsWith("with") && clauses[index - 1]?.startsWith("with")
        ? `, ${clause}`
        : ` ${clause}`,
    )
    .join("");
}

function describeFilter(
  qualifier: QualifierDefinition,
  filters: NonNullable<Filters>,
  prefixCommand: boolean,
  hasPattern: boolean,
): string | undefined {
  if (prefixCommand && qualifier.key === "contains" && hasPattern) return undefined;
  return describeQualifier(qualifier, filters[qualifier.key], prefixCommand);
}

function describeAudience(
  definition: ReturnType<typeof eventDefinition>,
  names: string[],
): string | undefined {
  return definition.audience !== "none" &&
    names.length > 0 &&
    !(definition.audience === "wildcard" && names.includes("*"))
    ? `from ${alternatives.format(names)}`
    : undefined;
}

/** Filter keys which change what a run does, not which events start one. */
const RUN_SETTINGS: ReadonlySet<string> = new Set([
  "max_consecutive_failures",
  "include_failed_logs",
  "report_on_failure",
]);

/** Said as a sentence of its own, so they do not run on from the filters. */
function runSettingsClause({ on }: TriggerDocument, literal: Literal): string {
  const parts: string[] = [];
  for (const [event, { filters }] of Object.entries(on)) {
    if (filters === undefined) continue;
    const written = (key: string) => literal(["on", event, "filters", key]);
    const { max_consecutive_failures: failures } = filters;
    if (failures !== undefined && written("max_consecutive_failures")) {
      parts.push(`stops after ${String(failures)} failures in a row on a branch`);
    }
    if (filters.include_failed_logs === true && written("include_failed_logs")) {
      parts.push("reads the failed job logs");
    }
    if (filters.report_on_failure === true && written("report_on_failure")) {
      parts.push("posts findings from an unfinished run");
    }
  }
  return parts.length === 0 ? "" : ` It ${together.format(parts)}.`;
}

function describeQualifier(
  { key, label }: QualifierDefinition,
  value: NonNullable<Filters>[QualifierDefinition["key"]],
  prefixCommand: boolean,
): string | undefined {
  if (value === undefined || value === "" || RUN_SETTINGS.has(key)) return undefined;
  const name = label.toLowerCase();
  if (key === "number") return `for number ${JSON.stringify(value)}`;
  if (typeof value === "string") {
    return describeTextQualifier({ key, name, value, prefixCommand });
  }
  if (Array.isArray(value)) {
    return describeListQualifier(key, name, value);
  }
  return Object.keys(value).length === 0 ? undefined : "with matching inputs";
}

function describeTextQualifier({
  key,
  name,
  value,
  prefixCommand,
}: {
  key: QualifierDefinition["key"];
  name: string;
  value: string;
  prefixCommand: boolean;
}): string {
  if (key === "repo" || key === "project") return `in ${name} ${value}`;
  const match = key === "pattern" || key === "contains";
  if (prefixCommand && match) return `with command prefix ${JSON.stringify(value)}`;
  const prefix = match || key === "exclude_contains" ? "and the" : "with";
  return `${prefix} ${name} ${JSON.stringify(value)}`;
}

function describeListQualifier(
  key: QualifierDefinition["key"],
  name: string,
  value: string[],
): string | undefined {
  if (value.length === 0) return undefined;
  const format = key === "labels" ? together : alternatives;
  const prefix = key === "exclude_labels" ? "without labels" : `with ${name}`;
  return `${prefix} ${format.format(value)}`;
}

interface DescribeYamlOptions {
  namedCallers?: boolean;
  /** Leaves out an event name the document also reuses elsewhere, for a reader who cannot see it. */
  hideSharedEventKeys?: boolean;
}

/**
 * A sentence for the trigger. `namedCallers: false` leaves out who may start it, for a reader who
 * cannot manage the trigger and so must not learn its allowlist. Whether the trigger can match at
 * all is still decided from the full configuration.
 */
export function describeTriggerYaml(
  yaml: string,
  { namedCallers = true, hideSharedEventKeys = false }: DescribeYamlOptions = {},
): string | undefined {
  if (yaml.trim() === "") return undefined;
  try {
    const read = readLiteralDocument(yaml, hideSharedEventKeys);
    if (read === undefined) return undefined;
    const parsed = TriggerDocumentSchema.safeParse(read.document.toJS());
    if (!parsed.success) return undefined;
    return describeTrigger(parsed.data, read.literal, namedCallers);
  } catch {
    return undefined;
  }
}

/**
 * Whether the value at a path of a stored document is written out where it stands, so it may be
 * shown to a reader who cannot see the document. A value shared through a YAML anchor may also be
 * an environment value, a prompt or a script, so it is not literal. Undefined when the document
 * cannot be read.
 */
export function literalPathReader(yaml: string): Literal | undefined {
  try {
    return readLiteralDocument(yaml)?.literal;
  } catch {
    return undefined;
  }
}

function readLiteralDocument(
  yaml: string,
  hideSharedEventKeys = false,
): { document: Document; literal: Literal } | undefined {
  const document = parseDocument(yaml, { compat: ["timestamp"] });
  if (document.errors.length > 0) return undefined;
  const targets = collectAliasTargets(document);
  const literal: Literal = (path) =>
    isLiteralAt({ document, path, aliasTargets: targets, hideSharedEventKeys });
  return { document, literal };
}

function collectAliasTargets(document: Document): Set<Node> {
  const targets = new Set<Node>();
  visit(document, {
    Alias(_key, alias) {
      const target = alias.resolve(document);
      if (target !== undefined) targets.add(target);
    },
  });
  return targets;
}

function childNode(node: unknown, key: string | number, aliasTargets: Set<Node>): unknown {
  if (isSeq(node)) return aliasTargets.has(node) ? undefined : node.get(key, true);
  if (!isMap(node) || aliasTargets.has(node) || node.items.some((pair) => isAlias(pair.key))) {
    return undefined;
  }
  return node.get(key, true);
}

/** Whether the document reuses the key node of an event, so its text may be a value elsewhere. */
function isSharedKey(document: Document, event: string | number, aliasTargets: Set<Node>) {
  const events = document.get("on", true);
  if (!isMap(events)) return false;
  const pair = events.items.find((item) => isScalar(item.key) && item.key.value === event);
  return pair !== undefined && isNode(pair.key) && aliasTargets.has(pair.key);
}

function isLiteralAt(options: {
  document: Document;
  path: readonly (string | number)[];
  aliasTargets: Set<Node>;
  hideSharedEventKeys: boolean;
}): boolean {
  const { document, path, aliasTargets, hideSharedEventKeys } = options;
  let node: unknown = document.contents;
  for (const key of path) node = childNode(node, key, aliasTargets);
  if (!isNode(node)) return false;
  // Event names are safe when the authored mapping key is literal, even if the rule is opaque.
  if (path.length === 2 && path[0] === "on") {
    return !hideSharedEventKeys || !isSharedKey(document, path[1] ?? "", aliasTargets);
  }
  let literal = true;
  visit(node, (_key, value) => {
    if (isNode(value) && (isAlias(value) || aliasTargets.has(value))) {
      literal = false;
      return visit.BREAK;
    }
    return undefined;
  });
  return literal;
}
