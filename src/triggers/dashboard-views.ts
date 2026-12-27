import { isOfflineReason } from "../daemons/offline-mark.js";

import { startedThroughApi, testOf } from "../reruns/delivery.js";

import type {
  ActivityRunKey,
  Database,
  OrganizationConnectionUsage,
  DeletedOrganizationTriggerRecord,
  OrganizationTriggerRecord,
  ProjectActivityRunListRecord,
  TriggerRunRecord,
} from "../db/types.js";

import { listFlags } from "./run-queue.js";

import {
  describeTriggerEvent,
  projectTriggerForm,
  type TriggerFormValue,
} from "./configuration/editor.js";
import { describeTriggerYaml, literalPathReader } from "./configuration/describe.js";

import { CONFIGURED_EVENT, declaredTriggerEvent, declaresReusedEvent } from "./event-key.js";

import type { OrganizationTriggerStore } from "./store.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { triggerConcurrency, triggerRunFacts } from "./run-facts.js";
import { visibleTimelineData } from "../run-timeline/member-redaction.js";
import { triggerStepsView, type TriggerStepsView } from "./step-view.js";

import { type decodeActivityCursor, encodeActivityCursor } from "./activity-cursor.js";

import type { RecentRuns } from "./recent-runs.js";
import { summarizeTrigger } from "../projects/activity-summary.js";

import { isRunTimelineExpired } from "../run-timeline/retention.js";

import type { RunDetailSnapshot, RunEventPage } from "./run-events.js";
import type { RunTimelineState } from "../run-timeline/store.js";

import type { TriggerDashboardOptions } from "./dashboard.js";

/** Shapes what the trigger dashboard reads into what its pages show. */

export type ActivityCursor = ReturnType<typeof decodeActivityCursor>;

export function connectionViews(connections: OrganizationConnectionUsage) {
  return [
    ...connections.slack.map(({ id, slug, teamName }) => ({
      id,
      slug,
      provider: "slack" as const,
      label: teamName,
    })),
    ...connections.discord.map(({ id, slug, guildName }) => ({
      id,
      slug,
      provider: "discord" as const,
      label: guildName,
    })),
    ...connections.github.map(({ id, slug, accountLogin }) => ({
      id,
      slug,
      provider: "github" as const,
      label: accountLogin,
    })),
    ...connections.linear.map(({ id, slug, linearOrganizationName }) => ({
      id,
      slug,
      provider: "linear" as const,
      label: linearOrganizationName,
    })),
  ];
}

export function shouldReadStopDetails(detail: RunDetailSnapshot, canAuthorizeStop: boolean) {
  return (
    (canAuthorizeStop && detail.timeline.status === "running") || detail.run.status === "canceled"
  );
}

export function runProgressView(
  progress: Awaited<ReturnType<Database["findRunProgressMessage"]>>,
  run: TriggerRunRecord,
) {
  return progress === undefined || run.payloadExpiredAt != null
    ? null
    : { state: progress.state, provider: progress.provider, failure: progress.failure };
}

export function timelineExpired(
  run: TriggerRunRecord,
  state: RunTimelineState | undefined,
  cutoff: Date,
) {
  return isRunTimelineExpired(
    {
      completedAt: run.completedAt,
      expiredAt: state?.expiredAt ?? null,
      payloadExpiredAt: run.payloadExpiredAt,
    },
    cutoff,
  );
}

export function shouldReconcileTimeline(
  run: TriggerRunRecord,
  state: RunTimelineState | undefined,
) {
  return run.outcome === "accepted" && run.status !== "running" && state?.sealedSeq == null;
}

export function visibleEvents(
  events: Awaited<ReturnType<Database["listRunTimelineEvents"]>>,
  forMember: boolean,
) {
  return events.map((event) => {
    const data = visibleTimelineData(event.kind, event.data, forMember);
    return data === event.data ? event : { ...event, data };
  });
}

export function timelinePageView(
  run: TriggerRunRecord,
  settings: NonNullable<TriggerDashboardOptions["runProgress"]>,
  state: RunTimelineState | undefined,
  {
    events,
    expired,
    retentionDays,
  }: {
    events: Awaited<ReturnType<Database["listRunTimelineEvents"]>>;
    expired: boolean;
    retentionDays: number;
  },
): RunEventPage {
  return {
    events: (expired ? [] : events).map(({ seq, kind, at, stepId, data }) => ({
      seq,
      kind,
      at: at.toISOString(),
      stepId,
      data,
    })),
    status: run.status,
    ...timelineSummary(state),
    // A rejected run, such as a skipped one, never gets a timeline: there is nothing to wait for.
    ...(run.outcome === "rejected" && state === undefined ? { sealedSeq: 0 } : {}),
    expired,
    timelineEnabled: settings.runTimelineEnabled,
    timelineUnavailable: !settings.runTimelineEnabled && state === undefined && events.length === 0,
    streamEnabled: settings.runStreamEnabled,
    retentionDays,
  };
}

export function activityRunScopes({
  trigger,
  legacyProjectId,
  legacyTriggerName,
}: {
  trigger: ActivityOwner;
  legacyProjectId: string | undefined;
  legacyTriggerName: string | undefined;
}) {
  const runtime = { projectId: trigger.runtimeProjectId };
  if (legacyProjectId === undefined || legacyTriggerName === undefined) return [runtime];
  return [runtime, { projectId: legacyProjectId, triggerName: legacyTriggerName }];
}

export function activityPageCursors(
  { older, newer }: { older: ActivityRunKey | null; newer: ActivityRunKey | null },
  {
    scope,
    requested,
    limit,
    rowCount,
  }: {
    scope: string;
    requested: ActivityCursor;
    limit: number;
    rowCount: number;
  },
) {
  // Only the newest page has a known rank after insertions ahead of a reverse cursor.
  const offset = requested?.offset ?? 0;
  const reverseOffset = offset === 0 ? null : offset;
  const startOffset = newer === null ? 0 : reverseOffset;
  const nextOffset = startOffset === null ? undefined : startOffset + rowCount;
  const previousOffset = startOffset === null ? undefined : Math.max(0, startOffset - limit);
  return {
    startOffset,
    nextCursor: older === null ? null : encodeActivityCursor("before", older, scope, nextOffset),
    previousCursor:
      newer === null ? null : encodeActivityCursor("after", newer, scope, previousOffset),
  };
}

/** Only an accepted run records when it ended. */
function completionTime(run: ProjectActivityRunListRecord["run"]): string | null {
  return "completedAt" in run ? (run.completedAt?.toISOString() ?? null) : null;
}

/** What the delivery says about who asked for the run. */
function originMarks({ source, deliveryId }: { source: string; deliveryId: string }) {
  return {
    ...(testOf(deliveryId) === undefined ? {} : { test: true as const }),
    ...(startedThroughApi(source, deliveryId) ? { viaApi: true as const } : {}),
  };
}

export function activityRow(
  trigger: ActivityOwner,
  { run, receipt, webhookActor }: ProjectActivityRunListRecord,
) {
  return Object.assign(
    {
      id: run.id,
      triggerId: trigger.id,
      triggerName: trigger.name,
      provider: receipt.provider,
      source: receipt.source,
      repo: run.payloadExpiredAt == null ? receipt.repo : (run.payloadSummary?.repository ?? null),
      payloadExpiredAt: run.payloadExpiredAt?.toISOString() ?? null,
      status: run.status,
      ...listFlags(run),
      ...missedRun(run),
      ...originMarks(receipt),
      receivedAt: receipt.receivedAt.toISOString(),
      startedAt: run.createdAt.toISOString(),
      completedAt: completionTime(run),
    },
    run.payloadExpiredAt == null &&
      receipt.payloadExpiryState == null &&
      receipt.source === "webhook.received"
      ? {
          webhookSummary: summarizeTrigger(receipt.source, {
            actor: webhookActor,
            input: run.prompt,
            trigger: run.configuredTriggerName,
          }),
        }
      : {},
  );
}

/** Said in the list too, so the runs an outage lost can be picked out. */
function missedRun(run: ProjectActivityRunListRecord["run"]): { missed?: string } {
  const reason = "failureReason" in run ? run.failureReason : null;
  return reason !== null && isOfflineReason(reason) ? { missed: reason } : {};
}

/** A trigger that runs can belong to, whether or not it still exists. */
export type ActivityOwner = DeletedOrganizationTriggerRecord;

interface TriggerViewInput {
  store: OrganizationTriggerStore;
  trigger: OrganizationTriggerRecord;
  lastTriggered:
    | {
        provider: string;
        source: string;
        status: string;
        queued?: true;
        skipped?: true;
        receivedAt: string;
      }
    | undefined;
  recentRuns: RecentRuns;
  canManage: boolean;
}

/** What a list row and a page header show for a trigger: derived from the configuration, never it. */
type TriggerAction =
  | { kind: "legacy" }
  | { kind: "script" }
  | { kind: "agent"; agent: string }
  | { kind: "advanced" };

/**
 * A reader who cannot manage the trigger gets `readable`, the steps view without authored text,
 * which labels anything shared through a YAML anchor generically. A manager's values come from the
 * draft.
 */
interface ExecutionSource {
  draft: TriggerFormValue | null;
  readable: TriggerStepsView | undefined;
}

function triggerTarget({ draft, readable }: ExecutionSource) {
  if (draft === null) return null;
  if (readable === undefined) {
    const daemon = [draft.daemon, ...(draft.fallbackDaemons ?? [])].join(", then ");
    return { daemon, cwd: draft.cwd };
  }
  return readable.status === "ready" ? { daemon: readable.daemon, cwd: readable.cwd } : null;
}

function firstStep({ draft, readable }: ExecutionSource) {
  if (draft === null) return undefined;
  if (readable === undefined) {
    const first = draft.steps[0];
    return first === undefined
      ? undefined
      : { script: first.action === "script", agent: first.agent };
  }
  const first = readable.status === "ready" ? readable.steps[0] : undefined;
  return first === undefined
    ? undefined
    : { script: first.kind === "script", agent: first.agent ?? undefined };
}

function triggerAction(source: ExecutionSource, format: string): TriggerAction {
  if (format === "legacy_multistep") return { kind: "legacy" };
  const first = firstStep(source);
  if (first?.script === true) return { kind: "script" };
  return first?.agent === undefined ? { kind: "advanced" } : { kind: "agent", agent: first.agent };
}

/**
 * The yaml and the editor draft hold the allowed callers, environment values, prompts and scripts,
 * so only people who can manage triggers receive them. Everyone else gets the derived summary
 * fields, which carry no caller names and no authored text.
 */
export async function triggerView({
  store,
  trigger,
  lastTriggered,
  recentRuns,
  canManage,
}: TriggerViewInput) {
  const revision = await store.activeRevision(trigger);
  const event = triggerEvent(revision.yaml, lastTriggered?.source, canManage);
  const legacy = trigger.format === "legacy_multistep";
  const draft = legacy ? null : editableDraft(revision.yaml);
  // The draft projects the event from the resolved document, so only a manager may rely on it.
  // A trigger with several events is named by the one that last ran it.
  const oneEvent = singleEventDraft(draft);
  const formEvent = canManage ? (oneEvent?.event ?? event) : event;
  const source: ExecutionSource = {
    draft,
    readable: canManage ? undefined : triggerStepsView(revision.yaml, { detail: false }),
  };
  return {
    id: trigger.id,
    name: trigger.name,
    enabled: trigger.enabled,
    ...triggerRunFacts(trigger.format, revision.yaml),
    format: trigger.format,
    updatedAt: trigger.updatedAt.toISOString(),
    lastTriggered: lastTriggeredView(lastTriggered),
    recentRuns,
    event: formEvent,
    provider: triggerProvider(formEvent, lastTriggered?.provider),
    description:
      describeTriggerYaml(revision.yaml, {
        namedCallers: canManage,
        hideSharedEventKeys: !canManage,
      }) ?? null,
    eventSummary: eventSummaryView({
      draft: oneEvent,
      event: formEvent,
      yaml: revision.yaml,
      canManage,
    }),
    target: triggerTarget(source),
    concurrency: triggerConcurrency(revision.yaml, canManage),
    action: triggerAction(source, trigger.format),
    ...managerFields({ revision, draft, legacy, canManage }),
  };
}

/**
 * A member gets the event kind alone unless the detail's value is written out where it stands: a
 * value that is, or contains, a YAML anchor or alias may also be an environment value or a prompt.
 */
function eventSummaryView(options: {
  draft: TriggerFormValue | null;
  event: string;
  yaml: string;
  canManage: boolean;
}) {
  const { draft, event, yaml, canManage } = options;
  if (event === CONFIGURED_EVENT) return { kind: "Configured event" };
  if (canManage) return describeTriggerEvent(draft, event);
  const summary = describeTriggerEvent(draft?.event === event ? draft : null, event);
  if (summary.detail === undefined) return summary;
  const field = draft?.event === "schedule.tick" ? "recurrence" : "connection";
  const literal = literalPathReader(yaml)?.(["on", event, field]) === true;
  return literal ? summary : { kind: summary.kind };
}

function singleEventDraft(draft: TriggerFormValue | null): TriggerFormValue | null {
  return draft?.otherEvents === undefined ? draft : null;
}

function editableDraft(yaml: string): TriggerFormValue | null {
  const projection = projectTriggerForm(yaml);
  return projection.status === "editable" ? projection.value : null;
}

function lastTriggeredView(last: TriggerViewInput["lastTriggered"]) {
  if (last === undefined) return null;
  const { status, receivedAt, queued } = last;
  return { status, receivedAt, ...(queued === undefined ? {} : { queued }) };
}

function managerFields({
  revision,
  draft,
  legacy,
  canManage,
}: {
  revision: { yaml: string; sourceEvidence: unknown };
  draft: TriggerFormValue | null;
  legacy: boolean;
  canManage: boolean;
}) {
  if (!canManage) return { blockers: [] };
  const blockers = legacy
    ? stringArray(record(revision.sourceEvidence)?.["conversionBlockers"])
    : [];
  return { blockers, yaml: revision.yaml, draft };
}

/** Only a member is told the event is configured; a manager can read the document itself. */
function triggerEvent(yaml: string, fallback: string | undefined, canManage: boolean): string {
  const declared = declaredTriggerEvent(yaml);
  if (declared !== undefined) return declared;
  return !canManage && declaresReusedEvent(yaml) ? CONFIGURED_EVENT : (fallback ?? "manual.run");
}

function triggerProvider(
  event: string,
  fallback: string | undefined,
):
  | "github"
  | "discord"
  | "slack"
  | "linear"
  | "manual"
  | "schedule"
  | "github_notification"
  | "configured" {
  if (event === "github.notification") return "github_notification";
  if (event === CONFIGURED_EVENT) return "configured";
  const provider = event.split(".")[0] ?? fallback;
  if (
    provider === "schedule" ||
    provider === "github" ||
    provider === "discord" ||
    provider === "slack" ||
    provider === "linear"
  ) {
    return provider;
  }
  return "manual";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function timelineSummary(state: RunTimelineState | undefined) {
  return {
    sealedSeq: state?.sealedSeq ?? null,
    stepRowsOmitted: state?.stepRowsOmitted ?? 0,
    origin: state?.origin ?? null,
    droppedCount: state?.droppedCount ?? 0,
  };
}

/** The last execution in step order that was placed on one of several daemons. */
export function daemonChoiceField(
  executions: readonly ({ launchIntent: LaunchMachineIntent | null } | undefined)[],
): Pick<RunDetailSnapshot, "daemonChoice"> {
  const intent = executions.findLast(
    (execution) => execution?.launchIntent?.daemonPlacement !== undefined,
  )?.launchIntent;
  if (intent?.daemonPlacement === undefined) return {};
  return {
    daemonChoice: { daemon: intent.environment.authoredSlug, ...intent.daemonPlacement },
  };
}
