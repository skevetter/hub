import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { isAgentStep, isNotifyStep, isRequestStep, isScriptStep } from "../config/compiler.js";
import {
  parseProjectConfiguration,
  ProjectConfigurationStore,
  resolveTriggerConfigurationForOrganization,
  type CompiledProjectConfiguration,
} from "../configuration/store.js";
import type { Database, DurableProviderEvent, OrganizationTriggerRecord } from "../db/types.js";
import { reportFailure } from "../failures/index.js";
import { sourceDestination } from "../held-replies/source.js";
import { testDeliveryPrefix } from "../reruns/delivery.js";
import { compileTriggerDocument } from "../triggers/configuration/legacy-migration.js";
import type {
  AcceptedTriggerProviderMatch,
  ExternalTrigger,
  TriggerProviderMatch,
} from "../triggers/index.js";
import { isAcceptedTriggerProviderMatch } from "../triggers/index.js";
import { providerEventDropReasonSummary } from "../triggers/drop-reason.js";
import { defaultInputs } from "../triggers/invocation.js";
import { eventKind, eventSources } from "./event-kind.js";
import type { TestRefusal } from "./refusal.js";
import type { TestEventScope } from "./store.js";

const LISTED = 20;
const TURNED_AWAY_LISTED = 5;
/** How many of the trigger's latest events are judged when looking for ones it turns away. */
const TURNED_AWAY_JUDGED = 100;
const ABOUT_LENGTH = 80;
/** How far back to look for events of this trigger's types among those on its connections. */
const SEARCH_PAGE = 100;
/** Every event on a connection is stored, so a trigger's own can be far down the list. */
const SEARCH_PAGES = 10;
const SCHEDULE_TICK = "schedule.tick";
/** Events these sources produce are decided where they are polled; no provider filters them. */
const UNFILTERED_SOURCES: Readonly<Record<string, string>> = {
  "github.notification": "github_notification",
};

export interface TestActor {
  organizationId: string;
  userId?: string | undefined;
  manager: boolean;
  canRead(triggerName: string): boolean;
}

export interface TestEvent {
  receiptId: string;
  source: string;
  receivedAt: string;
  /** What tells this event from the others: where it happened and how its text starts. */
  about: string;
  /** Why the trigger's filters would have dropped it; absent when they pass it. */
  filteredBecause?: string;
}

export type TestEventList =
  | { status: "events"; events: TestEvent[]; notHeld: readonly string[] }
  /** A schedule has no event to pick: the test is a tick now. */
  | { status: "schedule"; notHeld: readonly string[] }
  | { status: "refused"; reason: TestRefusal }
  | { status: "trigger_not_found" };

/** Stored events the trigger's current filters turn away, newest first. */
export type TurnedAwayList =
  | { status: "events"; events: TestEvent[] }
  | { status: "refused"; reason: TestRefusal }
  | { status: "trigger_not_found" };

export interface TestStart {
  /** Omitted for a schedule. */
  receiptId?: string | undefined;
  postReplies: boolean;
  /** A repeated request with the same key is one run. */
  requestKey: string;
}

export type TestResult =
  | { status: "started"; runId: string }
  | { status: "refused"; reason: TestRefusal }
  | { status: "trigger_not_found" };

export interface TestRuns {
  events(actor: TestActor, triggerName: string): Promise<TestEventList>;
  turnedAway(actor: TestActor, triggerName: string): Promise<TurnedAwayList>;
  start(actor: TestActor, triggerName: string, test: TestStart): Promise<TestResult>;
}

export interface TestRunOptions {
  database: Database;
  match(event: ExternalTrigger): Promise<{
    matches: readonly TriggerProviderMatch[];
    dropReason: string;
  }>;
  accept(
    event: DurableProviderEvent,
    match: AcceptedTriggerProviderMatch,
    configurationRevisionId: string,
  ): Promise<void>;
  now?: () => Date;
}

interface Target {
  trigger: OrganizationTriggerRecord;
  revisionId: string;
  configuration: CompiledProjectConfiguration;
  scope: TestEventScope;
}

type Unavailable = Extract<TestResult, { status: "refused" | "trigger_not_found" }>;

/** Null without a database; the engine is what reads and admits the event. */
export function createEngineTestRuns(
  database: Database | null,
  engine: { previewMatches: TestRunOptions["match"]; acceptDecidedRun: TestRunOptions["accept"] },
): TestRuns | null {
  return database === null
    ? null
    : createTestRuns({
        database,
        match: (event) => engine.previewMatches(event),
        accept: (...run) => engine.acceptDecidedRun(...run),
      });
}

function createTestRuns(options: TestRunOptions): TestRuns {
  return {
    async events(actor, triggerName) {
      const target = await findTarget(options.database, actor, triggerName);
      if ("status" in target) return target;
      const notHeld = actsAnyway(target);
      if (listensFor(target, SCHEDULE_TICK)) return { status: "schedule", notHeld };
      return { status: "events", events: await listEvents(options, target), notHeld };
    },
    async turnedAway(actor, triggerName) {
      const target = await findTarget(options.database, actor, triggerName);
      if ("status" in target) return target;
      return { status: "events", events: await listTurnedAway(options, target) };
    },
    async start(actor, triggerName, test) {
      const target = await findTarget(options.database, actor, triggerName);
      if ("status" in target) return target;
      if (listensFor(target, SCHEDULE_TICK)) return startTick(options, actor, target, test);
      return startFromEvent(options, actor, target, test);
    },
  };
}

function refused(reason: TestRefusal) {
  return { status: "refused" as const, reason };
}

function listensFor({ configuration }: Target, event: string): boolean {
  return configuration.triggers.some((trigger) => trigger.on === event);
}

/** What a held test still does by itself, because it is the trigger's own work. */
function actsAnyway({ configuration }: Target): string[] {
  const steps = configuration.triggers.flatMap((trigger) => trigger.steps);
  return [
    ...(steps.some(isRequestStep) ? ["HTTP request steps"] : []),
    ...(steps.some(isNotifyStep) ? ["notify steps"] : []),
    ...(steps.some(isScriptStep) ? ["script steps"] : []),
    ...(steps.some((step) => isAgentStep(step) && step.tools !== undefined)
      ? ["the Slack and Discord tools this trigger grants"]
      : []),
  ];
}

async function findTarget(
  database: Database,
  actor: TestActor,
  triggerName: string,
): Promise<Target | Unavailable> {
  if (!actor.canRead(triggerName)) return { status: "trigger_not_found" };
  if (!actor.manager) return refused("not_allowed");
  const triggers = await database.listOrganizationTriggers(actor.organizationId);
  const trigger = triggers.find((candidate) => candidate.name === triggerName);
  if (trigger === undefined) return { status: "trigger_not_found" };
  const revision = await database.findActiveProjectConfiguration(trigger.runtimeProjectId);
  if (revision === undefined) return refused("trigger_missing");
  const configuration = parseProjectConfiguration(revision);
  if (configuration.triggers.every(({ on }) => on === "manual.run")) {
    return refused("manual_trigger");
  }
  const scope = {
    organizationId: actor.organizationId,
    projectId: trigger.runtimeProjectId,
    routes: await triggerRoutes(database, actor.organizationId, trigger),
    sources: eventSources(configuration.triggers.map(({ on }) => on)),
  };
  return { trigger, revisionId: revision.id, configuration, scope };
}

/** The connections the trigger listens to, read from its document because a trigger that is off has no routes. */
async function triggerRoutes(
  database: Database,
  organizationId: string,
  trigger: OrganizationTriggerRecord,
): Promise<TestEventScope["routes"]> {
  const revision = await database.findOrganizationTriggerRevision(
    trigger.id,
    trigger.activeRevisionId,
  );
  if (revision === undefined) return [];
  try {
    const compiled = compileTriggerDocument(revision.yaml);
    const resolved = await resolveTriggerConfigurationForOrganization(database, organizationId, {
      environments: [compiled.environment],
      triggers: compiled.events,
    });
    return resolved.success ? resolved.routes : [];
  } catch (error) {
    // Events already routed to the trigger are still listed.
    reportFailure(error, { operation: "test_runs.routes", component: "triggers" });
    return [];
  }
}

/** The trigger's stored events, newest first, as far back as the search goes. */
async function* ownEvents(options: TestRunOptions, target: Target) {
  // One copy of the revision serves every event: reading it for each is what made lists slow.
  const stored = await new ProjectConfigurationStore(
    options.database,
    target.scope.projectId,
  ).getRevision(target.revisionId);
  let before: string | undefined;
  for (let page = 0; page < SEARCH_PAGES; page += 1) {
    const candidates = await options.database.testRuns.listEvents(
      target.scope,
      SEARCH_PAGE,
      before,
    );
    for (const candidate of candidates) {
      // Matching is computation only now, so let other work in between events.
      await setImmediate();
      const judged = await judgeEvent(options, target, {
        ...candidate,
        configurationRevisionId: target.revisionId,
        preview: true,
        ...(stored === undefined ? {} : { stored }),
      });
      if (judged !== undefined) yield judged;
    }
    if (candidates.length < SEARCH_PAGE) return;
    before = candidates.at(-1)?.providerEventReceiptId;
  }
}

async function listEvents(options: TestRunOptions, target: Target): Promise<TestEvent[]> {
  const events: TestEvent[] = [];
  for await (const { event } of ownEvents(options, target)) {
    events.push(event);
    if (events.length === LISTED) break;
  }
  return events;
}

async function listTurnedAway(options: TestRunOptions, target: Target): Promise<TestEvent[]> {
  const events: TestEvent[] = [];
  let judged = 0;
  for await (const { event, turnedAway } of ownEvents(options, target)) {
    if (turnedAway) events.push(event);
    judged += 1;
    if (events.length === TURNED_AWAY_LISTED || judged === TURNED_AWAY_JUDGED) break;
  }
  return events;
}

/** How a stored event reads, or undefined when the trigger has no use for its type. */
async function judgeEvent(
  options: TestRunOptions,
  target: Target,
  event: DurableProviderEvent & ExternalTrigger,
): Promise<{ event: TestEvent; turnedAway: boolean } | undefined> {
  const { passed, filteredBecause, turnedAway } = await filterVerdict(options, event);
  // An event which passes is already matched; only the others need matching without filters.
  const match =
    passed ?? (await decidedMatch(options, target, { ...event, unfiltered: true as const }));
  if (match === undefined) return undefined;
  return {
    turnedAway,
    event: {
      receiptId: event.providerEventReceiptId,
      source: event.source,
      receivedAt: event.receivedAt.toISOString(),
      about: describeEvent(event, match),
      ...(filteredBecause === undefined ? {} : { filteredBecause }),
    },
  };
}

function describeEvent(
  { source, payload }: DurableProviderEvent,
  { outputContext, invocation }: TriggerProviderMatch,
): string {
  const place = `${eventKind(source, payload)}, ${sourceDestination(outputContext)}`;
  const [line = ""] = invocation.prompt.trim().split("\n");
  if (line === "") return place;
  return `${place}: ${line.length > ABOUT_LENGTH ? `${line.slice(0, ABOUT_LENGTH)}…` : line}`;
}

/** Turned away means no run at all: an input the trigger rejects still makes a rejected run. */
async function filterVerdict(
  options: TestRunOptions,
  event: DurableProviderEvent & ExternalTrigger,
): Promise<{ passed?: TriggerProviderMatch; filteredBecause?: string; turnedAway: boolean }> {
  if (UNFILTERED_SOURCES[event.source] !== undefined) return { turnedAway: false };
  const reasons: string[] = [];
  const { matches, dropReason } = await readMatches(options, {
    ...event,
    onFiltered: (reason) => reasons.push(reason),
  });
  const [match] = matches;
  if (match === undefined) {
    return {
      filteredBecause:
        reasons[0] ?? providerEventDropReasonSummary(dropReason) ?? "It did not match the filters.",
      turnedAway: dropReason === "trigger_filters_rejected",
    };
  }
  return match.invocation.status === "rejected"
    ? { filteredBecause: match.invocation.reason, turnedAway: false }
    : { passed: match, turnedAway: false };
}

/** A stored event a provider cannot read matches nothing, so one bad event does not hide the rest. */
async function readMatches(options: TestRunOptions, event: ExternalTrigger) {
  try {
    return await options.match(event);
  } catch (error) {
    reportFailure(error, { operation: "test_runs.match", component: "triggers" });
    return { matches: [], dropReason: "no_trigger_for_source" };
  }
}

/** What the run would be made of, filters aside; undefined when the event is of another type. */
async function decidedMatch(
  options: TestRunOptions,
  { configuration }: Target,
  event: DurableProviderEvent & ExternalTrigger,
): Promise<TriggerProviderMatch | undefined> {
  const provider = UNFILTERED_SOURCES[event.source];
  if (provider === undefined) return (await readMatches(options, event)).matches[0];
  const trigger = configuration.triggers.find(({ on }) => on === event.source);
  if (trigger === undefined) return undefined;
  return ownMatch(configuration, trigger, {
    provider,
    deliveryId: event.deliveryId,
    event: event.payload,
  });
}

/** A match for an event no provider reads: it has no prompt, only the trigger's default inputs. */
function ownMatch(
  configuration: CompiledProjectConfiguration,
  trigger: CompiledProjectConfiguration["triggers"][number],
  triggerContext: { provider: string; deliveryId: string; event: unknown },
): AcceptedTriggerProviderMatch {
  return {
    triggerName: trigger.name,
    conversation: null,
    invocation: { status: "accepted", prompt: "", inputs: defaultInputs(trigger.inputs) },
    triggerContext,
    outputContext: { provider: triggerContext.provider },
    hubConfig: configuration,
  };
}

async function startFromEvent(
  options: TestRunOptions,
  actor: TestActor,
  target: Target,
  { receiptId, postReplies, requestKey }: TestStart,
): Promise<TestResult> {
  if (receiptId === undefined) return refused("event_type_mismatch");
  const deliveryId = testDeliveryId(receiptId, postReplies, requestKey);
  // A retried request gets its first answer, whatever has happened to the event since.
  const earlier = await findStarted(options.database, target, deliveryId);
  if (earlier !== undefined) return { status: "started", runId: earlier };
  const source = await options.database.testRuns.findEvent(target.scope, receiptId);
  if (source === undefined)
    return refused(await whyUnavailable(options.database, actor, receiptId));
  const readable = {
    ...source,
    configurationRevisionId: target.revisionId,
    preview: true as const,
  };
  if ((await decidedMatch(options, target, { ...readable, unfiltered: true })) === undefined) {
    return refused("event_type_mismatch");
  }
  const event = await options.database.testRuns.persistReceipt({
    ...receiptInput(actor, target, deliveryId),
    sourceReceiptId: receiptId,
  });
  if (event === undefined) return refused("payload_expired");
  const match = await decidedMatch(options, target, { ...event, unfiltered: true });
  if (match === undefined) return refused("event_type_mismatch");
  if (!isAcceptedTriggerProviderMatch(match)) return refused("event_unreadable");
  // A held test stays out of the real conversation, so the next real event does not continue it.
  const conversation = postReplies ? match.conversation : null;
  return admit(options, target, event, { ...match, conversation });
}

async function startTick(
  options: TestRunOptions,
  actor: TestActor,
  target: Target,
  { postReplies, requestKey }: TestStart,
): Promise<TestResult> {
  const deliveryId = testDeliveryId(target.trigger.id, postReplies, requestKey);
  const earlier = await findStarted(options.database, target, deliveryId);
  if (earlier !== undefined) return { status: "started", runId: earlier };
  const trigger = target.configuration.triggers.find(({ on }) => on === SCHEDULE_TICK);
  if (trigger === undefined) return refused("event_type_mismatch");
  const now = (options.now?.() ?? new Date()).toISOString();
  const payload = {
    schedule: {
      trigger_id: target.trigger.id,
      scheduled_at: now,
      timezone: await scheduleTimezone(options.database, target.trigger),
    },
  };
  const event = await options.database.testRuns.persistReceipt({
    ...receiptInput(actor, target, deliveryId),
    tick: { payload },
  });
  if (event === undefined) return refused("payload_expired");
  const context = { provider: "schedule", deliveryId, event: event.payload };
  return admit(options, target, event, ownMatch(target.configuration, trigger, context));
}

async function scheduleTimezone(database: Database, trigger: OrganizationTriggerRecord) {
  const revision = await database.findOrganizationTriggerRevision(
    trigger.id,
    trigger.activeRevisionId,
  );
  if (revision === undefined) return "UTC";
  const { authored } = compileTriggerDocument(revision.yaml);
  return authored.on[SCHEDULE_TICK]?.recurrence?.timezone ?? "UTC";
}

function testDeliveryId(sourceId: string, postReplies: boolean, requestKey: string): string {
  const digest = createHash("sha256").update(requestKey).digest("base64url");
  return `${testDeliveryPrefix(sourceId, !postReplies)}${digest}`;
}

function receiptInput(actor: TestActor, target: Target, deliveryId: string) {
  return {
    organizationId: actor.organizationId,
    projectId: target.trigger.runtimeProjectId,
    configurationRevisionId: target.revisionId,
    deliveryId,
    ...(actor.userId === undefined ? {} : { startedByUserId: actor.userId }),
  };
}

async function findStarted(database: Database, target: Target, deliveryId: string) {
  const { organizationId } = target.trigger;
  const receipt = await database.findProviderEventReplayMetadata(organizationId, { deliveryId });
  if (receipt === undefined) return undefined;
  for (const { name } of target.configuration.triggers) {
    const run = await database.findTriggerRunForReceipt(
      organizationId,
      target.trigger.runtimeProjectId,
      receipt.id,
      name,
    );
    if (run !== undefined) return run.id;
  }
  return undefined;
}

async function whyUnavailable(
  database: Database,
  actor: TestActor,
  receiptId: string,
): Promise<TestRefusal> {
  const receipt = await database.findProviderEventReplayMetadata(actor.organizationId, {
    id: receiptId,
  });
  return receipt !== undefined && receipt.payloadExpiryState != null
    ? "payload_expired"
    : "event_type_mismatch";
}

/** Filters were not asked; entitlement, concurrency and the daemon apply as to any run. */
async function admit(
  options: TestRunOptions,
  target: Target,
  event: DurableProviderEvent,
  match: AcceptedTriggerProviderMatch,
): Promise<TestResult> {
  await options.accept(event, match, target.revisionId);
  const runId = await findStarted(options.database, target, event.deliveryId);
  return runId === undefined ? refused("trigger_missing") : { status: "started", runId };
}
