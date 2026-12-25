import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { DataCell, DataRow, DataTable, DataTableSkeleton } from "../components/app/data-table.js";
import { FailureAlert, NoticeAlert, type Failure } from "../components/app/failure-alert.js";
import { PageAlert } from "../components/app/page-alert.js";
import { ConfirmAction } from "../components/app/confirm-action.js";
import { FollowBottom } from "../components/app/follow-bottom.js";
import { Duration } from "../components/app/duration.js";
import { Figure, Figures, type FigureTone } from "../components/app/figure.js";
import { StateBlock } from "../components/app/state-block.js";
import { PageHeader } from "../components/app/page.js";
import { formatAbsolute, RelativeTime } from "../components/app/relative-time.js";
import { Section } from "../components/app/section.js";
import { runListState, runState, type StateTone } from "../components/app/state-label.js";
import { StatusPill } from "../components/app/status-pill.js";
import { SummaryPanel } from "../components/app/summary-panel.js";
import { useRouteTenant } from "../projects/context.js";
import { useCrumbLabel } from "../navigation/crumb-label-context.js";
import { useSnapshotQuery } from "../queries/index.js";
import { runDetailSnapshot, stopRun } from "./functions.js";
import type { RunDaemonWait } from "./run-daemon-wait.js";
import type { RunConnection, RunDetailSnapshot, RunEventPage } from "./run-events.js";
import { progressMessageIsSetting, progressMessageLabel } from "./run-progress-message.js";
import { RunPromptSection } from "./run-prompt.js";
import { RunResultSection, runResult } from "./run-result.js";
import { RunSteps } from "./run-steps.js";
import {
  pendingApproval,
  RunApprovalSection,
  RunApprovalStickyActions,
  useStepDecision,
  type ApprovalProps,
  type Decide,
} from "./run-approval.js";
import { readWaitingStep, type ApprovalDecision } from "../workflows/wait-output.js";
import { runSourceLabel } from "./run-source-label.js";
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
import { replyFailureLabels } from "../run-replies/store.js";

export { progressMessageIsSetting, progressMessageLabel } from "./run-progress-message.js";

const TIMELINE_COLUMNS = [
  { header: "Time" },
  { header: "Event" },
  { header: "Detail", fill: true },
];
const EMPTY_TIMELINE = { title: "No timeline events yet" };
const NO_EVENTS: RunEventPage["events"] = [];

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
  const replyPending = awaitingRunReply(state.status, detail);
  const waiting = state.status === "running" && hasWaitingStep(detail.steps);
  const answering = useRunAnswer(detail, state, organizationSlug);
  useEffect(() => {
    if (!cleanupPending && !replyPending && !waiting) return undefined;
    return pollRunDetail(() => {
      void queryClient.invalidateQueries({ queryKey: runDetailKey(organizationSlug, runId) });
    });
  }, [cleanupPending, organizationSlug, queryClient, replyPending, runId, waiting]);
  const { stop, confirm, readImpact } = useRunStop(detail, organizationSlug, runId, queryClient);
  const stoppedStatus =
    stop.data?.status === "ok" && stop.data.data.status === "stopped"
      ? stop.data.data.runStatus
      : undefined;
  const timeline = useMemo(
    () => (stoppedStatus === undefined ? state : { ...state, status: stoppedStatus }),
    [state, stoppedStatus],
  );
  return (
    <RunDetailView
      detail={detail}
      timeline={timeline}
      connection={state.connection}
      stopBusy={stop.isPending}
      onStop={confirm}
      readStopImpact={readImpact}
      stopError={stop.data?.status === "error" ? stop.data : stop.error}
      {...answering}
    />
  );
}

function hasWaitingStep(steps: RunDetailSnapshot["steps"]) {
  return steps.some(
    (step) => step.status === "running" && readWaitingStep(step.output) !== undefined,
  );
}

/** A step that started or ended after the page was read has output the page does not have yet. */
function useStepEventRefresh(
  detail: RunDetailSnapshot,
  events: RunEventPage["events"],
  organizationSlug: string,
) {
  const queryClient = useQueryClient();
  const runId = detail.run.id;
  const read = detail.timeline.events.at(-1)?.seq ?? 0;
  const changed = events.reduce(
    (latest, event) =>
      event.kind === "step_started" || event.kind === "step_finished" ? event.seq : latest,
    0,
  );
  useEffect(() => {
    if (changed <= read) return;
    void queryClient.invalidateQueries({ queryKey: runDetailKey(organizationSlug, runId) });
  }, [changed, organizationSlug, queryClient, read, runId]);
}

/** What the page needs to answer the approval the run is waiting on. */
function useRunAnswer(detail: RunDetailSnapshot, state: RunEventPage, organizationSlug: string) {
  useStepEventRefresh(detail, state.events, organizationSlug);
  const decision = useStepDecision(organizationSlug, detail.run.id);
  const sendDecision = decision.mutate;
  const stepId = state.status === "running" ? pendingApproval(detail.steps)?.stepId : undefined;
  const onDecide = useCallback(
    (answer: ApprovalDecision) => {
      if (stepId !== undefined) sendDecision({ stepId, decision: answer });
    },
    [sendDecision, stepId],
  );
  return {
    onDecide,
    decisionBusy: decision.isPending,
    decisionError: decision.data?.status === "error" ? decision.data : decision.error,
  };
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

export function RunDetailView({
  detail,
  timeline = detail.timeline,
  connection = null,
  stopBusy = false,
  onStop,
  readStopImpact,
  stopError,
  decisionBusy = false,
  onDecide,
  decisionError,
}: {
  detail: RunDetailSnapshot;
  decisionBusy?: boolean;
  onDecide?: Decide;
  decisionError?: Failure | undefined;
  timeline?: RunEventPage;
  connection?: RunConnection;
  stopBusy?: boolean;
  onStop?: (confirmation: StopConfirmation) => Promise<BrowserStopResult | undefined>;
  readStopImpact?: () => Promise<StopConfirmation | undefined>;
  stopError?: Failure;
}) {
  const { run } = detail;
  const { events, rows, terminal, timing, result, summary } = useRunView(detail, timeline);
  const approval = approvalProps(detail, terminal, {
    busy: decisionBusy,
    onDecide,
    error: decisionError,
  });
  return (
    <>
      <div className="min-w-0 max-w-full overflow-hidden [&_p]:break-words">
        <PageHeader
          title={run.configuredTriggerName}
          description={`Started with ${runSourceLabel(run.source, run.provider)} on ${formatAbsolute(timing.startedAt)}`}
        >
          <StopRunAction
            detail={detail}
            terminal={terminal}
            busy={stopBusy}
            onConfirm={onStop}
            readImpact={readStopImpact}
          />
        </PageHeader>
      </div>
      <RunNotices detail={detail} timeline={timeline} stopError={stopError} />
      <RunHeadline status={timeline.status} timing={timing} connection={connection} />
      {approval === undefined ? null : <RunApprovalSection {...approval} />}
      <RunOverview run={run} result={result} summary={summary} />
      {renderRunTimeline(timeline, events, rows)}
      <RunSteps steps={detail.steps} events={events} terminal={terminal} />
      <RunTechnicalDetails detail={detail} rows={rows} />
      {approval === undefined ? null : <RunApprovalStickyActions {...approval} />}
    </>
  );
}

/** Everything the page derives from the run and its timeline. */
function useRunView(detail: RunDetailSnapshot, timeline: RunEventPage) {
  const events = timeline.expired ? NO_EVENTS : timeline.events;
  const rows = useMemo(
    () => timelineRows(events, timeline.droppedCount),
    [events, timeline.droppedCount],
  );
  const terminal = timeline.status !== "running";
  const timing = useMemo(() => runTiming(detail, timeline), [detail, timeline]);
  const result = useMemo(() => runResult(detail), [detail]);
  const summary = useMemo(
    () => runSummaryRows({ detail, timing, result }),
    [detail, timing, result],
  );
  return { events, rows, terminal, timing, result, summary };
}

function approvalProps(
  detail: RunDetailSnapshot,
  terminal: boolean,
  answering: Omit<ApprovalProps, "approval" | "canDecide">,
): ApprovalProps | undefined {
  const approval = terminal ? undefined : pendingApproval(detail.steps);
  if (approval === undefined) return undefined;
  return { approval, canDecide: detail.canDecide === true, ...answering };
}

/** The facts sit beside what was asked and answered, and follow it on a narrow screen. */
function RunOverview({
  run,
  result,
  summary,
}: {
  run: RunDetailSnapshot["run"];
  result: ReturnType<typeof runResult>;
  summary: ReturnType<typeof runSummaryRows>;
}) {
  return (
    <div className="mb-8 grid gap-x-6 gap-y-8 lg:grid-cols-12">
      <div className="min-w-0 lg:col-span-8">
        <RunPromptSection run={run} />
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
  timeline,
  stopError,
}: {
  detail: RunDetailSnapshot;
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
      {timeline.status === "canceled" ? <CanceledRunNotice details={detail.stopDetails} /> : null}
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

interface StopRunActionProps {
  detail: RunDetailSnapshot;
  terminal: boolean;
  busy: boolean;
  onConfirm:
    | ((confirmation: StopConfirmation) => Promise<BrowserStopResult | undefined>)
    | undefined;
  readImpact: (() => Promise<StopConfirmation | undefined>) | undefined;
}

function StopRunAction({ detail, terminal, busy, onConfirm, readImpact }: StopRunActionProps) {
  const { confirmation, impact, changeOpen, confirm } = useStopConfirmation(
    detail,
    onConfirm,
    readImpact,
  );
  const retrying = detail.stopDetails?.retryAttemptId != null;
  if (hideStopAction(detail, terminal, retrying, onConfirm)) return null;
  const repeat = impact === undefined ? retrying : impact.retryAttemptId !== undefined;
  const label = repeat ? "Stop again" : "Stop run";
  return (
    <ConfirmAction
      label={label}
      title={repeat ? "Send another interrupt?" : "Stop this run?"}
      description={stopDescription(impact?.confirmedPeerCount, repeat, confirmation?.message)}
      confirmLabel={label}
      cancelLabel={repeat ? "Close" : "Keep running"}
      destructive
      busy={busy}
      confirmDisabled={impact === undefined}
      keepOpenOnConfirm
      open={confirmation !== null}
      onOpenChange={changeOpen}
      onConfirm={confirm}
    />
  );
}

function hideStopAction(
  detail: RunDetailSnapshot,
  terminal: boolean,
  retrying: boolean,
  onConfirm: StopRunActionProps["onConfirm"],
) {
  return !detail.canStop || (terminal && !retrying) || onConfirm === undefined;
}

function useStopConfirmation(
  detail: RunDetailSnapshot,
  onConfirm: StopRunActionProps["onConfirm"],
  readImpact: StopRunActionProps["readImpact"],
) {
  const [confirmation, setConfirmation] = useState<{
    impact?: StopConfirmation;
    message?: string;
  } | null>(null);
  const request = useRef(0);
  const snapshotCount = detail.stopDetails?.otherAttachedRunCount;
  const snapshotAttempt = detail.stopDetails?.retryAttemptId;
  const changeOpen = useCallback(
    (open: boolean) => {
      const generation = ++request.current;
      setConfirmation(open ? {} : null);
      if (!open) return;
      const read =
        readImpact?.() ?? Promise.resolve(snapshotImpact(snapshotCount, snapshotAttempt));
      void read
        .catch(() => undefined)
        .then((impact) => {
          if (request.current !== generation) return undefined;
          setConfirmation(
            impact === undefined
              ? { message: "Hub couldn't check the impact. Close the dialog and try again." }
              : { impact },
          );
          return undefined;
        });
    },
    [readImpact, snapshotAttempt, snapshotCount],
  );
  const impact = confirmation?.impact;
  const confirm = useCallback(() => {
    if (impact === undefined || onConfirm === undefined) return;
    const generation = request.current;
    void onConfirm(impact).then((result) => {
      if (request.current !== generation) return undefined;
      if (result?.status === "conflict") {
        setConfirmation({
          impact: { ...impact, confirmedPeerCount: result.otherAttachedRunCount },
          message: "Review the updated impact and confirm again.",
        });
      } else if (result?.status === "stopped") {
        changeOpen(false);
      } else {
        setConfirmation({ impact, message: "Hub couldn't send the Stop request. Try again." });
      }
      return undefined;
    });
  }, [changeOpen, impact, onConfirm]);
  return { confirmation, impact, changeOpen, confirm };
}

function snapshotImpact(
  count: StopConfirmation["confirmedPeerCount"] | undefined,
  attempt: string | null | undefined,
): StopConfirmation | undefined {
  if (count === undefined) return undefined;
  return { confirmedPeerCount: count, ...(attempt == null ? {} : { retryAttemptId: attempt }) };
}

function stopDescription(
  peerCount: number | undefined,
  repeat: boolean,
  message: string | undefined,
): string {
  const previous = repeat ? "Hub could not confirm delivery of the previous interrupt." : undefined;
  if (peerCount === undefined)
    return [previous, message ?? "Checking which runs have work attached to the agent..."]
      .filter(Boolean)
      .join(" ");
  const effect = repeat
    ? "A new interrupt can stop the agent's current work."
    : "Hub will cancel this run, skip its remaining steps, and request an interrupt for active work.";
  const peers =
    peerCount === 0
      ? undefined
      : `${peerCount} other ${peerCount === 1 ? "run has" : "runs have"} work attached to this agent. If the daemon confirms the interrupt, those runs can fail. Overlapping Stops may share one interrupt.`;
  return [
    message,
    previous,
    effect,
    peers,
    "If the daemon is offline, Hub will wait for it to reconnect before sending.",
  ]
    .filter(Boolean)
    .join(" ");
}

function DaemonWaitNotice({ wait }: { wait: RunDaemonWait }) {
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

/** How long it has taken, over how it stands: the two facts a run page is opened for. */
function RunHeadline({
  status,
  timing,
  connection,
}: {
  status: RunEventPage["status"];
  timing: ReturnType<typeof runTiming>;
  connection: RunConnection;
}) {
  const listed = runListState(status);
  const exact = runState(status).label;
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

function runSummaryRows({
  detail,
  timing,
  result,
}: {
  detail: RunDetailSnapshot;
  timing: ReturnType<typeof runTiming>;
  result: ReturnType<typeof runResult>;
}) {
  const { run } = detail;
  const { startedAt, completedAt } = timing;
  return [
    ...(run.webhookSummary?.headline === undefined
      ? []
      : [{ label: "Event", value: run.webhookSummary.headline }]),
    { label: "Started", value: <RelativeTime value={startedAt} /> },
    ...runProviderRows(detail),
    ...(run.repo ? [{ label: "Repository", value: run.repo }] : []),
    ...(Math.abs(Date.parse(startedAt) - Date.parse(run.receivedAt)) > 1000
      ? [{ label: "Received", value: <RelativeTime value={run.receivedAt} /> }]
      : []),
    ...(completedAt === null
      ? []
      : [{ label: "Completed", value: <RelativeTime value={completedAt} /> }]),
    ...(run.failureReason === null || result.kind === "failed"
      ? []
      : [{ label: "Failure reason", value: run.failureReason }]),
  ];
}

function runTiming(detail: RunDetailSnapshot, timeline: RunEventPage) {
  const { run } = detail;
  const events = timeline.events;
  const finished = events.find((event) => event.kind === "run_finished");
  const completedAt = run.completedAt ?? finished?.at ?? null;
  const startedAt = detail.steps.reduce<string>(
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
