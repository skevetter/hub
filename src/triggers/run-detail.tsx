import { RunFailure } from "./run-failure.js";
import { useCallback, useEffect, useMemo, type ReactNode } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { StickyActions } from "../components/app/sticky-actions.js";
import { DataCell, DataRow, DataTable, DataTableSkeleton } from "../components/app/data-table.js";
import { FailureAlert, NoticeAlert, type Failure } from "../components/app/failure-alert.js";
import { PageAlert } from "../components/app/page-alert.js";
import { FollowBottom } from "../components/app/follow-bottom.js";
import { Duration } from "../components/app/duration.js";
import { PHONE_LINK } from "../components/app/phone-link.js";
import { cn } from "../lib/utils.js";
import { Figure, Figures, type FigureTone } from "../components/app/figure.js";
import { StateBlock } from "../components/app/state-block.js";
import { PageHeader } from "../components/app/page.js";
import { formatAbsolute, RelativeTime } from "../components/app/relative-time.js";
import { Section } from "../components/app/section.js";
import { runListState, runState, type StateTone } from "../components/app/state-label.js";
import { StatusPill } from "../components/app/status-pill.js";
import { SummaryPanel } from "../components/app/summary-panel.js";
import { useRouteTenant } from "../projects/context.js";
import { COST_ESTIMATE_NOTE, formatCost, formatTokens, totalUsage } from "../usage/format.js";
import { useLateUsage } from "./run-late-usage.js";
import { useCrumbLabel } from "../navigation/crumb-label-context.js";
import { useSnapshotQuery } from "../queries/index.js";
import { rerunCheck, rerunRun, runDetailSnapshot, stopRun } from "./functions.js";
import { RunAgain, type RunRerunActions } from "./rerun-dialog.js";
import type { RunDaemonWait } from "./run-daemon-wait.js";
import type { RunConnection, RunDetailSnapshot, RunEventPage } from "./run-events.js";
import { progressMessageIsSetting, progressMessageLabel } from "./run-progress-message.js";
import { StopRunAction } from "./run-stop-action.js";
import { RunPromptSection } from "./run-prompt.js";
import { RunResultSection, runResult } from "./run-result.js";
import { RunSteps } from "./run-steps.js";
import {
  approvalProps,
  RunApprovalSection,
  RunApprovalStickyActions,
  useRunAnswer,
  type Answering,
} from "./run-approval.js";
import { runSourceLabel } from "./run-source-label.js";
import { WouldHaveSent } from "./held-replies.js";
import { RunTechnicalDetails } from "./run-technical-details.js";
import {
  stopCleanupNotes,
  stopCoalescedNote,
  type BrowserStopResult,
  type StopConfirmation,
} from "./run-stop.js";
import { timelineRows, type TimelineRow } from "./run-timeline-view.js";
import { pollRunDetail } from "./run-event-subscription.js";
import { runDetailKey, useRunEvents } from "./use-run-events.js";
import { runReadClock, runReadResult } from "./run-read.js";
import { ConcurrencyNotice, isWaiting } from "./run-concurrency.js";
import { replyFailureLabels } from "../run-replies/store.js";

export { progressMessageIsSetting, progressMessageLabel } from "./run-progress-message.js";

const TIMELINE_COLUMNS = [
  { header: "Time" },
  { header: "Event" },
  { header: "Detail", fill: true },
];
const EMPTY_TIMELINE = { title: "No timeline events yet" };
const NO_EVENTS: RunEventPage["events"] = [];
const FINISHED_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "canceled",
]);
const RERUN_LINK = cn("text-link underline underline-offset-4", PHONE_LINK);

export function RunDetailPanel({ runId }: { runId: string }) {
  const tenant = useRouteTenant();
  const organizationSlug = tenant.organization.slug;
  const load = useServerFn(runDetailSnapshot);
  const requests = runReadClock(useQueryClient());
  const snapshot = useSnapshotQuery({
    queryKey: runDetailKey(organizationSlug, runId),
    queryFn: async () => {
      const sequence = requests.issue();
      return runReadResult(sequence, await load({ data: { organizationSlug, runId } }));
    },
  });
  useCrumbLabel(
    `/o/${organizationSlug}/activity/${runId}`,
    snapshot.status === "success" ? snapshot.data.value?.run.configuredTriggerName : undefined,
  );
  if (snapshot.status === "pending") return <RunDetailLoading />;
  if (snapshot.status === "error" || snapshot.data.value === null)
    return <RunDetailUnavailable organizationSlug={organizationSlug} error={snapshot.error} />;
  return (
    <LiveRunDetail
      key={`${organizationSlug}\0${runId}`}
      detail={snapshot.data.value}
      initialSequence={snapshot.data.sequence}
      organizationSlug={organizationSlug}
    />
  );
}

export function RunDetailLoading() {
  return (
    <>
      <PageHeader title="Run detail" />
      <DataTableSkeleton label="Run timeline" columns={TIMELINE_COLUMNS} />
    </>
  );
}

export function RunDetailUnavailable({
  organizationSlug,
  error,
}: {
  organizationSlug: string;
  error: Failure;
}) {
  return (
    <>
      <PageHeader title="Run detail" />
      <Section>
        <FailureAlert title="Run unavailable" error={error} fallback="This run is unavailable." />
        <a
          className="text-link hover:underline"
          href={`/o/${encodeURIComponent(organizationSlug)}/activity`}
        >
          Back to activity
        </a>
      </Section>
    </>
  );
}

function LiveRunDetail({
  detail,
  organizationSlug,
  initialSequence,
}: {
  detail: RunDetailSnapshot;
  organizationSlug: string;
  initialSequence: number;
}) {
  const state = useRunEvents({
    organizationSlug,
    runId: detail.run.id,
    after: detail.timeline.events.at(-1)?.seq ?? 0,
    initial: detail.timeline,
    initialSequence,
  });
  const queryClient = useQueryClient();
  const runId = detail.run.id;
  const cleanupPending = detail.stopDetails?.cleanupState === "waiting_for_daemon";
  // Getting a slot changes no status either, so only reading the run again shows it.
  const replyPending =
    awaitingRunReply(state.status, detail) || isWaiting(detail.concurrency, state.status);
  const { waiting, ...answering } = useRunAnswer(detail, state, organizationSlug);
  useEffect(() => {
    if (!cleanupPending && !replyPending && !waiting) return undefined;
    return pollRunDetail(() => {
      void queryClient.invalidateQueries({ queryKey: runDetailKey(organizationSlug, runId) });
    });
  }, [cleanupPending, organizationSlug, queryClient, replyPending, runId, waiting]);
  useLateUsage(detail, state.status, () => {
    void queryClient.invalidateQueries({ queryKey: runDetailKey(organizationSlug, runId) });
  });
  const { stop, confirm, readImpact } = useRunStop(detail, organizationSlug, runId, queryClient);
  const stoppedStatus =
    stop.data?.status === "ok" && stop.data.data.status === "stopped"
      ? stop.data.data.runStatus
      : undefined;
  const timeline = useMemo(
    () => (stoppedStatus === undefined ? state : { ...state, status: stoppedStatus }),
    [state, stoppedStatus],
  );
  const rerun = useRunRerun(organizationSlug, runId);
  return (
    <RunDetailView
      detail={detail}
      organizationSlug={organizationSlug}
      rerun={rerun}
      timeline={timeline}
      connection={state.connection}
      stopBusy={stop.isPending}
      onStop={confirm}
      readStopImpact={readImpact}
      stopError={stop.data?.status === "error" ? stop.data : stop.error}
      answering={answering}
    />
  );
}

function useRunRerun(organizationSlug: string, runId: string): RunRerunActions {
  const check = useServerFn(rerunCheck);
  const send = useServerFn(rerunRun);
  const navigate = useNavigate();
  return useMemo(
    () => ({
      check: () => check({ data: { organizationSlug, runId } }),
      start: async (requestKey: string) => {
        const result = await send({ data: { organizationSlug, runId, requestKey } });
        if (result.status === "ok" && result.data.status === "rerun") {
          await navigate({
            to: "/o/$organizationSlug/activity/$runId",
            params: { organizationSlug, runId: result.data.runId },
          });
        }
        return result;
      },
    }),
    [check, navigate, organizationSlug, runId, send],
  );
}

function awaitingRunReply(status: RunEventPage["status"], detail: RunDetailSnapshot) {
  return (
    status !== "running" && (detail.reply?.state === "pending" || detail.reply?.state === "sending")
  );
}

function useRunStop(
  detail: RunDetailSnapshot,
  organizationSlug: string,
  runId: string,
  queryClient: ReturnType<typeof useQueryClient>,
) {
  const sendStop = useServerFn(stopRun);
  const load = useServerFn(runDetailSnapshot);
  const stop = useMutation({
    mutationFn: (confirmation: StopConfirmation) =>
      sendStop({ data: { organizationSlug, runId, ...confirmation } }),
    onSuccess: async (result) => {
      if (result.status !== "ok" || result.data.status !== "stopped") return;
      await queryClient.invalidateQueries({
        queryKey: runDetailKey(organizationSlug, detail.run.id),
      });
    },
  });
  const sendConfirmation = stop.mutateAsync;
  const confirm = useCallback(
    async (confirmation: StopConfirmation) => {
      const result = await sendConfirmation(confirmation).catch(() => undefined);
      return result?.status === "ok" ? result.data : undefined;
    },
    [sendConfirmation],
  );
  const readImpact = useCallback(async () => {
    const result = await load({ data: { organizationSlug, runId } });
    if (result.status !== "ok" || !result.data?.canStop || result.data.stopDetails === undefined)
      return undefined;
    const { otherAttachedRunCount, retryAttemptId } = result.data.stopDetails;
    return {
      confirmedPeerCount: otherAttachedRunCount,
      ...(retryAttemptId === null ? {} : { retryAttemptId }),
    };
  }, [load, organizationSlug, runId]);
  return { stop, confirm, readImpact };
}

const NOT_ANSWERING: Answering = { decisionBusy: false, onDecide: undefined };

export function RunDetailView({
  detail,
  timeline = detail.timeline,
  connection = null,
  stopBusy = false,
  onStop,
  readStopImpact,
  stopError,
  answering = NOT_ANSWERING,
  organizationSlug = "",
  rerun,
}: {
  detail: RunDetailSnapshot;
  answering?: Answering;
  organizationSlug?: string;
  rerun?: RunRerunActions;
  timeline?: RunEventPage;
  connection?: RunConnection;
  stopBusy?: boolean;
  onStop?: (confirmation: StopConfirmation) => Promise<BrowserStopResult | undefined>;
  readStopImpact?: () => Promise<StopConfirmation | undefined>;
  stopError?: Failure;
}) {
  const { events, rows, terminal, timing, result, summary, reason } = useRunView(
    detail,
    timeline,
    organizationSlug,
  );
  const approval = approvalProps(detail, terminal, answering);
  const again = runAgainPlacement(timeline.status, rerun, {
    organizationSlug,
    blocked: detail.rerunBlocked,
  });
  return (
    <>
      <RunHeader
        {...{ detail, terminal, stopBusy, onStop, readStopImpact, rerunButton: again.header }}
        startedAt={timing.startedAt}
      />
      <RunStanding
        {...{ detail, organizationSlug, timeline, stopError, timing, connection, reason }}
      />
      {approval === undefined ? null : <RunApprovalSection {...approval} />}
      <RunOverview detail={detail} result={result} summary={summary} />
      <WouldHaveSent detail={detail} />
      {renderRunTimeline(timeline, events, rows)}
      <RunSteps detail={detail} events={events} terminal={terminal} />
      <RunTechnicalDetails detail={detail} rows={rows} />
      {approval === undefined ? null : <RunApprovalStickyActions {...approval} />}
      {again.bar}
    </>
  );
}

function RunHeader({
  detail,
  startedAt,
  terminal,
  stopBusy,
  onStop,
  readStopImpact,
  rerunButton,
}: {
  detail: RunDetailSnapshot;
  startedAt: string;
  terminal: boolean;
  stopBusy: boolean;
  onStop: ((confirmation: StopConfirmation) => Promise<BrowserStopResult | undefined>) | undefined;
  readStopImpact: (() => Promise<StopConfirmation | undefined>) | undefined;
  rerunButton: ReactNode;
}) {
  const { run } = detail;
  return (
    <div className="min-w-0 max-w-full overflow-hidden [&_p]:break-words">
      <PageHeader
        title={run.configuredTriggerName}
        description={`Started with ${runSourceLabel(run.source, run.provider, run)} on ${formatAbsolute(startedAt)}`}
      >
        <StopRunAction
          detail={detail}
          terminal={terminal}
          busy={stopBusy}
          onConfirm={onStop}
          readImpact={readStopImpact}
        />
        {rerunButton}
      </PageHeader>
    </div>
  );
}

/** Everything the page derives from the run and its timeline. */
function useRunView(detail: RunDetailSnapshot, timeline: RunEventPage, organizationSlug: string) {
  const events = timeline.expired ? NO_EVENTS : timeline.events;
  const rows = useMemo(
    () => timelineRows(events, timeline.droppedCount),
    [events, timeline.droppedCount],
  );
  const terminal = timeline.status !== "running";
  return { events, rows, terminal, ...useRunFacts(detail, timeline, organizationSlug) };
}

function useRunFacts(detail: RunDetailSnapshot, timeline: RunEventPage, organizationSlug: string) {
  const timing = useMemo(() => runTiming(detail, timeline), [detail, timeline]);
  const result = useMemo(() => runResult(detail), [detail]);
  const summary = useMemo(
    () => runSummaryRows({ detail, organizationSlug, timing }),
    [detail, organizationSlug, timing],
  );
  return { timing, result, summary, reason: headlineReason(detail, result) };
}

/**
 * Where Run again goes: the page header, and for a run that did not finish, which is the one a
 * phone reader came to run again, the bar above the phone's bottom bar instead.
 */
function runAgainPlacement(
  status: string,
  actions: RunRerunActions | undefined,
  where: { organizationSlug: string; blocked: RunDetailSnapshot["rerunBlocked"] },
) {
  if (actions === undefined || !FINISHED_STATUSES.has(status)) return { header: null, bar: null };
  const button = <RunAgain actions={actions} {...where} />;
  if (status !== "failed" && status !== "timed_out") return { header: button, bar: null };
  return {
    header: <div className="hidden md:contents">{button}</div>,
    bar: <StickyActions>{button}</StickyActions>,
  };
}

/** The facts sit beside what was asked and answered, and follow it on a narrow screen. */
function RunOverview({
  detail,
  result,
  summary,
}: {
  detail: RunDetailSnapshot;
  result: ReturnType<typeof runResult>;
  summary: ReturnType<typeof runSummaryRows>;
}) {
  return (
    <div className="mb-8 grid gap-x-6 gap-y-8 lg:grid-cols-12">
      <div className="min-w-0 lg:col-span-8">
        <RunPromptSection
          run={detail.run}
          {...(detail.runsNoAgent === undefined ? {} : { runsNoAgent: detail.runsNoAgent })}
        />
        <RunResultSection view={result} />
      </div>
      <div className="min-w-0 lg:col-span-4">
        <SummaryPanel label="Run" inline rows={summary} />
      </div>
    </div>
  );
}

function RunNotices({
  detail,
  organizationSlug,
  timeline,
  stopError,
}: {
  detail: RunDetailSnapshot;
  organizationSlug: string;
  timeline: RunEventPage;
  stopError: Failure | undefined;
}) {
  const terminal = timeline.status !== "running";
  return (
    <>
      {renderStopFailure(stopError)}
      {terminal || detail.daemonWait === undefined ? null : (
        <DaemonWaitNotice wait={detail.daemonWait} />
      )}
      <ConcurrencyNotice
        note={detail.concurrency}
        status={timeline.status}
        linkClassName={RERUN_LINK}
        activityHref={`/o/${encodeURIComponent(organizationSlug)}/activity`}
      >
        {timeline.status === "canceled" ? <CanceledRunNotice details={detail.stopDetails} /> : null}
      </ConcurrencyNotice>
      {renderPayloadNotice(detail.run.payloadExpiredAt)}
    </>
  );
}

function renderRunTimeline(
  timeline: RunEventPage,
  events: RunEventPage["events"],
  rows: readonly TimelineRow[],
) {
  const notice = timelineNotice(timeline);
  return (
    <Section title="Timeline">
      {notice === null ? null : (
        <NoticeAlert tone="neutral" title={notice}>
          {timeline.origin === "derived" && !timeline.expired
            ? "No tool events were recorded for this run"
            : null}
        </NoticeAlert>
      )}
      {/* Under a notice, an empty table would only say a second time that there is nothing. */}
      {timeline.expired || (notice !== null && rows.length === 0) ? null : (
        <FollowBottom version={events.at(-1)?.seq ?? 0}>
          <DataTable
            label="Run timeline"
            columns={TIMELINE_COLUMNS}
            isEmpty={rows.length === 0}
            empty={EMPTY_TIMELINE}
          >
            {rows.map((row) => (
              <DataRow key={row.key}>
                <DataCell muted>
                  <RelativeTime value={row.at} />
                </DataCell>
                <DataCell>{row.label}</DataCell>
                <DataCell>{row.detail}</DataCell>
              </DataRow>
            ))}
          </DataTable>
        </FollowBottom>
      )}
    </Section>
  );
}

function renderStopFailure(stopError: Failure | undefined) {
  return stopError == null ? null : (
    <FailureAlert
      page
      title="Stop failed"
      error={stopError}
      fallback="Hub couldn't stop this run."
    />
  );
}

function renderPayloadNotice(expiredAt: RunDetailSnapshot["run"]["payloadExpiredAt"]) {
  return expiredAt == null ? null : (
    <PageAlert role="status" tone="neutral" title="Run payload expired">
      This run's original event, inputs, prompts, and outputs expired under this Hub's retention
      policy.
    </PageAlert>
  );
}

function DaemonWaitNotice({ wait }: { wait: RunDaemonWait }) {
  if (!("since" in wait)) {
    return (
      <PageAlert role="status" tone="neutral" title={`Waiting for room on ${wait.daemonSlug}`}>
        {wait.agents} of {wait.limit} agents are running there. The run continues when one finishes.
      </PageAlert>
    );
  }
  return (
    <PageAlert role="status" tone="neutral" title={`Waiting for daemon ${wait.daemonSlug}`}>
      It went offline <RelativeTime value={wait.since} />. The run continues when it reconnects.
    </PageAlert>
  );
}

function CanceledRunNotice({ details }: { details: RunDetailSnapshot["stopDetails"] }) {
  let note = details === undefined ? null : stopCleanupNotes[details.cleanupState];
  if (details?.cleanupState === "confirmed" && details.coalesced) note = stopCoalescedNote;
  return (
    <PageAlert
      role="status"
      tone="neutral"
      title={`Stopped by ${details?.stoppedByName || "a person"}`}
    >
      {note}
    </PageAlert>
  );
}

/** What needs saying about the run, over how it stands. */
function RunStanding({
  timing,
  connection,
  reason,
  ...notices
}: Parameters<typeof RunNotices>[0] & {
  timing: ReturnType<typeof runTiming>;
  connection: RunConnection;
  reason: ReturnType<typeof headlineReason>;
}) {
  const { status } = notices.timeline;
  return (
    <>
      <RunNotices {...notices} />
      <RunHeadline
        status={status}
        queued={isWaiting(notices.detail.concurrency, status)}
        skipped={notices.detail.concurrency?.state === "skipped"}
        timing={timing}
        connection={connection}
      />
      {reason === null ? null : (
        <div className="mb-8">
          <RunFailure {...reason} />
        </div>
      )}
    </>
  );
}

/** How long it has taken, over how it stands: the two facts a run page is opened for. */
function RunHeadline({
  status,
  queued,
  skipped,
  timing,
  connection,
}: {
  status: RunEventPage["status"];
  queued: boolean;
  skipped: boolean;
  timing: ReturnType<typeof runTiming>;
  connection: RunConnection;
}) {
  const listed = runListState(status, queued, skipped);
  // A queued run's status is `running`, which would read against its own block.
  // So would a skipped run's `rejected`.
  const exact = queued || skipped ? listed.label : runState(status).label;
  const elapsed = useMemo(
    () => <Duration {...timing} running={status === "running"} />,
    [status, timing],
  );
  return (
    <Figures label="Run">
      <Figure value={elapsed} unit="duration" tone={figureTone(listed.tone)}>
        <span className="flex flex-wrap items-center gap-2 pt-1">
          <StateBlock state={listed} />
          {/* The exact status, when the list folds it into another word. */}
          {exact === listed.label ? null : <span>{exact}</span>}
          <ConnectionPill connection={connection} />
        </span>
      </Figure>
    </Figures>
  );
}

function figureTone(tone: StateTone): FigureTone | undefined {
  return tone === "attention" || tone === "live" ? tone : undefined;
}

function rerunRows(detail: RunDetailSnapshot, organizationSlug: string) {
  const { run, reruns } = detail;
  const href = (runId: string) =>
    `/o/${encodeURIComponent(organizationSlug)}/activity/${encodeURIComponent(runId)}`;
  return [
    ...(run.rerunOf === undefined
      ? []
      : [
          {
            label: "Run again from",
            value: (
              <a className={RERUN_LINK} href={href(run.rerunOf)}>
                Earlier run
              </a>
            ),
          },
        ]),
    ...(reruns === undefined
      ? []
      : [
          {
            label: "Run again as",
            value: (
              <ul className="grid gap-1">
                {reruns.map((rerun) => (
                  <li key={rerun.runId}>
                    <a className={RERUN_LINK} href={href(rerun.runId)}>
                      <span>
                        Run from <RelativeTime value={rerun.createdAt} />
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            ),
          },
        ]),
  ];
}

function triggerVersionRows({ triggerVersion }: RunDetailSnapshot, organizationSlug: string) {
  if (triggerVersion === undefined) return [];
  const { triggerId, version } = triggerVersion;
  return [
    {
      label: "Trigger version",
      value: (
        <a
          className={RERUN_LINK}
          href={`/o/${encodeURIComponent(organizationSlug)}/triggers/${triggerId}#version-${version}`}
        >
          Version {version}
        </a>
      ),
    },
  ];
}

function runSummaryRows({
  detail,
  organizationSlug,
  timing,
}: {
  detail: RunDetailSnapshot;
  organizationSlug: string;
  timing: ReturnType<typeof runTiming>;
}) {
  const { run } = detail;
  const { startedAt, completedAt } = timing;
  return [
    ...(run.webhookSummary?.headline === undefined
      ? []
      : [{ label: "Event", value: run.webhookSummary.headline }]),
    { label: "Started", value: <RelativeTime value={startedAt} /> },
    ...daemonRows(detail),
    ...runProviderRows(detail),
    ...triggerVersionRows(detail, organizationSlug),
    ...rerunRows(detail, organizationSlug),
    ...(run.repo ? [{ label: "Repository", value: run.repo }] : []),
    ...(Math.abs(Date.parse(startedAt) - Date.parse(run.receivedAt)) > 1000
      ? [{ label: "Received", value: <RelativeTime value={run.receivedAt} /> }]
      : []),
    ...(completedAt === null
      ? []
      : [{ label: "Completed", value: <RelativeTime value={completedAt} /> }]),
    ...runUsageRows(detail),
  ];
}

/** The reason the headline gives. A run with an agent gives it under Result instead. */
function headlineReason(detail: RunDetailSnapshot, result: ReturnType<typeof runResult>) {
  const { failureReason } = detail.run;
  if (failureReason === null || result.kind === "failed") return null;
  // The notice above already says another run took this one's place.
  if (detail.concurrency?.state === "canceled_by_trigger") return null;
  return { reason: failureReason, failure: detail.run.failure };
}

const STOPPED_STEP = new Set(["failed", "timed_out", "canceled"]);

/** Nothing for a run without an agent; otherwise says what was and was not reported. */
function runUsageRows({ steps, earlierSteps = [] }: RunDetailSnapshot) {
  // Every pass of a repeated run was paid for.
  const agents = [...earlierSteps, ...steps].filter((step) => step.isAgent);
  if (agents.length === 0) return [];
  const total = totalUsage(agents.map((step) => step.usage ?? null));
  const unpriced = agents.filter((step) => (step.usage?.costUsd ?? null) === null).length;
  const note =
    total.costUsd === null || unpriced === 0
      ? ""
      : `, without ${unpriced} of ${agents.length} steps that did not report one`;
  // An agent stopped mid-turn never says what the turn cost, and limits cannot count what is unsaid.
  const stopped = agents.some(
    (step) => (step.usage?.costUsd ?? null) === null && STOPPED_STEP.has(step.status),
  );
  const counted = stopped
    ? ". A stopped agent may not report its cost, and spending limits count that as $0."
    : "";
  return [
    {
      label: "Estimated cost",
      value: (
        <>
          {`${formatCost(total.costUsd)}${note}${counted}`}
          <span className="block text-xs text-muted-foreground">{COST_ESTIMATE_NOTE}</span>
        </>
      ),
    },
    { label: "Tokens", value: formatTokens(total) },
  ];
}

function daemonRows({ daemonChoice }: RunDetailSnapshot) {
  if (daemonChoice === undefined) return [];
  const { daemon, listed, unavailable } = daemonChoice;
  const skipped = unavailable.map((name) => ` ${name} was offline.`).join("");
  return [
    { label: "Daemon", value: <span className="font-mono">{daemon}</span> },
    { label: "Chosen from", value: `${listed.join(", ")}.${skipped}` },
  ];
}

function runTiming(detail: RunDetailSnapshot, timeline: RunEventPage) {
  const { run } = detail;
  const events = timeline.events;
  const finished = events.find((event) => event.kind === "run_finished");
  const completedAt = run.completedAt ?? finished?.at ?? null;
  const startedAt = [...(detail.earlierSteps ?? []), ...detail.steps].reduce<string>(
    (earliest, step) =>
      step.startedAt !== null && step.startedAt < earliest ? step.startedAt : earliest,
    run.createdAt,
  );
  const durationMs =
    typeof finished?.data["durationMs"] === "number" ? finished.data["durationMs"] : null;
  return { startedAt, completedAt, durationMs };
}

function runProviderRows(detail: RunDetailSnapshot) {
  const { run } = detail;
  return [
    ...(run.payloadSummary?.providerLink == null
      ? []
      : [
          {
            label: "Provider",
            value: (
              <a className="text-link hover:underline" href={run.payloadSummary.providerLink}>
                Open provider item
              </a>
            ),
          },
        ]),
    ...(progressMessageIsSetting(detail)
      ? []
      : [
          {
            label: "Progress message",
            value:
              run.payloadSummary?.progress.link == null ? (
                progressMessageLabel(detail)
              ) : (
                <a className="text-link hover:underline" href={run.payloadSummary.progress.link}>
                  {progressMessageLabel(detail)}
                </a>
              ),
          },
        ]),
    ...(detail.reply === undefined
      ? []
      : [
          {
            label: "Agent reply",
            value: replyLabel(detail.reply),
          },
        ]),
    ...(run.webhookSummary?.prompt === undefined
      ? []
      : [{ label: "Message", value: run.webhookSummary.prompt }]),
  ];
}

function replyLabel(reply: NonNullable<RunDetailSnapshot["reply"]>): string {
  if (reply.failure !== null) return `Reply not posted: ${replyFailureLabels[reply.failure]}`;
  if (reply.state === "sent") return "Posted to Linear";
  return "Waiting for reply delivery";
}

function timelineNotice(timeline: RunEventPage) {
  if (timeline.expired)
    return `The timeline for this run expired after ${String(timeline.retentionDays)} days`;
  if (!timeline.timelineEnabled) return "The run timeline is off on this Hub";
  if (timeline.origin === "derived") return "This run finished before the timeline was turned on";
  return null;
}

export function ConnectionPill({ connection }: { connection: RunConnection }) {
  if (connection === null) return null;
  return <StatusPill tone={connection === "Live" ? "success" : "neutral"}>{connection}</StatusPill>;
}
