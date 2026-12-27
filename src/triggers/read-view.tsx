import { TriggerAlerts } from "../alerts/trigger-alerts.js";
import { TriggerLimits, TriggerPauseAlert } from "../limits/trigger-limits.js";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { FailureAlert } from "../components/app/failure-alert.js";
import { LoadingLine, Spinner } from "../components/app/loading.js";
import { PageHeader, PageHeaderSkeleton } from "../components/app/page.js";
import { RelativeTime } from "../components/app/relative-time.js";
import { Section } from "../components/app/section.js";
import { StickyActions } from "../components/app/sticky-actions.js";
import { StatusLine } from "../components/app/status-line.js";
import { SummaryPanel } from "../components/app/summary-panel.js";
import { Button } from "../components/ui/button.js";
import { useCrumbLabel } from "../navigation/crumb-label-context.js";
import { useSnapshotQuery } from "../queries/index.js";
import { triggerEventClause } from "./configuration/describe.js";
import { DeleteTriggerButton, useDeleteTrigger } from "./delete-trigger.js";
import { dropManagerQueries, resetManagerQueries } from "./editor-query.js";
import {
  runManualTrigger,
  startTriggerTest,
  triggerReadSnapshot,
  triggerTestEvents,
  type TriggerSnapshot,
} from "./functions.js";
import { RunNowDialog, type RunNowOutcome } from "./run-now-dialog.js";
import type { RunNowPayload } from "./run-now-form.js";
import { ToggleTriggerButton, ToggleTriggerFailure, useToggleTrigger } from "./toggle-trigger.js";
import { TestTrigger, type TriggerTestActions } from "./test-dialog.js";
import { TriggerTurnedAway } from "./turned-away.js";
import { TRIGGER_PROVIDER_LABELS } from "./list-providers.js";
import {
  RunLink,
  TriggerReadRuns,
  triggerReadRunsKey,
  type TriggerReadScope,
} from "./read-runs.js";
import { TriggerReadSteps } from "./read-steps.js";
import { TriggerHistory } from "./read-history.js";
import { TriggerInvocation } from "./read-invocation.js";
import { PHONE_LINK } from "../components/app/phone-link.js";
import { ADD_EMAIL_HINT, manualAccess, runNowBlockedReason } from "./run-now-reason.js";

type Trigger = TriggerSnapshot["triggers"][number];
type TriggerState = NonNullable<Parameters<typeof PageHeader>[0]["status"]>;
const NO_EDITOR_SEARCH = {};
const NO_INPUTS = { inputs: [], prompt: false };

export function TriggerReadPanel(scope: TriggerReadScope) {
  const { organizationSlug, triggerId } = scope;
  const load = useServerFn(triggerReadSnapshot);
  const queryClient = useQueryClient();
  const snapshot = useSnapshotQuery({
    queryKey: ["triggers", organizationSlug, "read", triggerId],
    queryFn: async () => {
      const result = await load({ data: scope });
      // An editor snapshot or the manager's steps must not outlive a read that shows the viewer
      // can no longer manage.
      if (result.status === "ok" && !result.data.canManage) {
        dropManagerQueries(queryClient, organizationSlug);
      }
      return result;
    },
    withholdAfterRefusal: true,
  });
  const { refused } = snapshot;
  useEffect(() => {
    if (refused) void resetManagerQueries(queryClient, organizationSlug);
  }, [refused, queryClient, organizationSlug]);
  if (snapshot.status === "pending") {
    return (
      <>
        <PageHeaderSkeleton />
        <LoadingLine>Loading trigger</LoadingLine>
      </>
    );
  }
  const trigger = snapshot.data?.triggers.find(({ id }) => id === triggerId);
  if (trigger === undefined) {
    return (
      <FailureAlert
        title="Trigger unavailable"
        error={snapshot.error}
        fallback="This trigger no longer exists or is unavailable."
        onRetry={snapshot.refetch}
      />
    );
  }
  return (
    <TriggerReadView
      scope={scope}
      trigger={trigger}
      canManage={snapshot.data?.canManage === true}
    />
  );
}

function TriggerReadView({
  scope,
  trigger,
  canManage,
}: {
  scope: TriggerReadScope;
  trigger: Trigger;
  canManage: boolean;
}) {
  useCrumbLabel(`/o/${scope.organizationSlug}/triggers/${scope.triggerId}`, trigger.name);
  const state = triggerState(trigger);
  const runner = useManualRun(scope, trigger);
  const reason = triggerRunReason(trigger, canManage);
  const description = triggerDescription(trigger);
  return (
    <>
      <TriggerReadHeader
        scope={scope}
        title={trigger.name}
        description={description}
        state={state}
        enabled={trigger.enabled}
        reason={reason}
        canManage={canManage}
        runner={runner}
        testable={!trigger.manual}
        manual={trigger.manual}
      />
      <div className="grid min-w-0 gap-6 lg:grid-cols-3">
        <div className="min-w-0 lg:col-span-2">
          <TriggerReadRuns {...scope} />
          {canManage && hasFilteredEvents(trigger) ? <TriggerTurnedAway {...scope} /> : null}
          <TriggerLimits {...scope} />
          <TriggerReadSteps {...scope} canManage={canManage} />
          <TriggerInvocation
            organizationSlug={scope.organizationSlug}
            triggerName={trigger.name}
            manual={trigger.manual}
            enabled={trigger.enabled}
            canManage={canManage}
            access={manualAccess({
              enabled: trigger.enabled,
              noCallers: trigger.noCallers,
              reason,
            })}
          />
          {canManage ? <TriggerAlerts {...scope} /> : null}
          {canManage ? (
            <TriggerHistory {...scope} name={trigger.name} enabled={trigger.enabled} />
          ) : null}
        </div>
        <TriggerFacts trigger={trigger} />
      </div>
      {trigger.manual ? <PhoneRunBar scope={scope} reason={reason} runner={runner} /> : null}
      <RunNowPrompt triggerId={scope.triggerId} runner={runner} />
    </>
  );
}

/** A run started by hand or on a schedule has no event for a filter to turn away. */
function hasFilteredEvents({ manual, event }: Trigger): boolean {
  return !manual && event !== "schedule.tick";
}

function triggerDescription({ description, event }: Trigger): string {
  return (
    description ??
    `When ${triggerEventClause(event)}, run the configured action on the configured daemon.`
  );
}

function TriggerTest({ scope }: { scope: TriggerReadScope }) {
  const list = useServerFn(triggerTestEvents);
  const start = useServerFn(startTriggerTest);
  const navigate = useNavigate();
  const { organizationSlug, triggerId } = scope;
  const actions = useMemo<TriggerTestActions>(
    () => ({
      list: () => list({ data: { organizationSlug, triggerId } }),
      start: (test) => start({ data: { organizationSlug, triggerId, ...test } }),
      onStarted: (runId) =>
        void navigate({
          to: "/o/$organizationSlug/activity/$runId",
          params: { organizationSlug, runId },
        }),
    }),
    [list, start, navigate, organizationSlug, triggerId],
  );
  return <TestTrigger actions={actions} />;
}

function PhoneRunBar({
  scope,
  reason,
  runner,
}: {
  scope: TriggerReadScope;
  reason: string | null;
  runner: ManualRun;
}) {
  return (
    <StickyActions>
      <RunFailure scope={scope} run={runner.run} />
      <RunStatus scope={scope} run={runner.run} reason={reason} id="run-reason-phone" />
      <RunNowButton
        reason={reason}
        reasonId="run-reason-phone"
        runner={runner}
        className="max-md:h-11"
      />
    </StickyActions>
  );
}

function triggerRunReason(trigger: Trigger, canManage: boolean) {
  return runNowBlockedReason({
    enabled: trigger.enabled,
    manual: trigger.manual,
    noCallers: trigger.noCallers,
    legacy: trigger.format === "legacy_multistep",
    eligibility: trigger.runNow,
    canManage,
  });
}

type ManualRun = ReturnType<typeof useManualRun>;

/** The list position the reader came from, carried into the editor. */
function useEditorSearch() {
  return (
    useLocation({ select: ({ state: history }) => history.triggerListSearch }) ?? NO_EDITOR_SEARCH
  );
}

/** What only someone who manages triggers is offered in the header. */
function ManagerActions({
  scope,
  title,
  description,
  enabled,
  testable,
  toggler,
  remover,
}: {
  scope: TriggerReadScope;
  title: string;
  description: string;
  enabled: boolean;
  testable: boolean;
  toggler: ReturnType<typeof useToggleTrigger>;
  remover: ReturnType<typeof useDeleteTrigger>;
}) {
  const search = useEditorSearch();
  return (
    <>
      <ToggleTriggerButton
        name={title}
        enabled={enabled}
        description={description}
        scope={scope}
        runner={toggler}
      />
      {testable ? <TriggerTest scope={scope} /> : null}
      <Button variant="outline" asChild>
        <Link to="/o/$organizationSlug/triggers/$triggerId/edit" params={scope} search={search}>
          Edit
        </Link>
      </Button>
      <DeleteTriggerButton name={title} scope={scope} runner={remover} />
    </>
  );
}

function TriggerReadHeader({
  scope,
  title,
  description,
  state,
  enabled,
  reason,
  canManage,
  runner,
  testable,
  manual,
}: {
  scope: TriggerReadScope;
  title: string;
  description: string;
  state: TriggerState;
  enabled: boolean;
  reason: string | null;
  canManage: boolean;
  runner: ManualRun;
  testable: boolean;
  /** Only a manual event can be run by hand, so no other trigger offers to. */
  manual: boolean;
}) {
  const remover = useDeleteTrigger(scope);
  const toggler = useToggleTrigger(scope);
  return (
    <div>
      <PageHeader title={title} description={description} status={state}>
        {manual ? (
          <RunNowButton
            reason={reason}
            reasonId="run-reason-desktop"
            runner={runner}
            className="max-md:hidden"
          />
        ) : null}
        {canManage ? (
          <ManagerActions
            scope={scope}
            title={title}
            description={description}
            enabled={enabled}
            testable={testable}
            toggler={toggler}
            remover={remover}
          />
        ) : null}
      </PageHeader>
      <TriggerPauseAlert {...scope} canManage={canManage} />
      <ToggleTriggerFailure enabled={enabled} runner={toggler} />
      <DeleteFailure error={remover.failure} />
      {manual ? (
        <div className="mb-6 max-md:hidden">
          <RunFailure scope={scope} run={runner.run} page />
          <RunStatus scope={scope} run={runner.run} reason={reason} id="run-reason-desktop" />
        </div>
      ) : null}
    </div>
  );
}

function DeleteFailure({ error }: { error: ReturnType<typeof useDeleteTrigger>["failure"] }) {
  if (!error) return null;
  return (
    <FailureAlert
      page
      title="Trigger not deleted"
      error={error}
      fallback="Hub couldn't delete this trigger."
    />
  );
}

function RunNowButton({
  reason,
  reasonId,
  runner: { run, startRun },
  className,
}: {
  reason: string | null;
  reasonId: string;
  runner: ManualRun;
  className: string;
}) {
  return (
    <Button
      className={className}
      onClick={startRun}
      disabled={reason !== null || run.isPending}
      aria-busy={run.isPending}
      aria-describedby={reason === null ? undefined : reasonId}
    >
      {run.isPending ? <Spinner /> : null}
      Run now
    </Button>
  );
}

function RunStatus({
  scope,
  run,
  reason,
  id,
}: {
  scope: TriggerReadScope;
  run: ManualRun["run"];
  reason: string | null;
  id: string;
}) {
  const result = run.data;
  const search = useEditorSearch();
  return (
    <StatusLine>
      {reason !== null ? <span id={id}>{reason} </span> : null}
      {reason === ADD_EMAIL_HINT ? (
        <Link
          to="/o/$organizationSlug/triggers/$triggerId/edit"
          params={scope}
          search={search}
          className={`underline underline-offset-2 ${PHONE_LINK}`}
        >
          Edit{" "}
        </Link>
      ) : null}
      {result?.status === "ok" ? (
        <>
          Run started.{" "}
          <RunLink organizationSlug={scope.organizationSlug} runId={result.data.runId}>
            View run
          </RunLink>
        </>
      ) : null}
    </StatusLine>
  );
}

const UNCONFIRMED_RUN =
  "Hub couldn't confirm that a run started. Check Recent runs before you try again.";

/** A click that started no run says so as an alert, not in the quiet line a started run uses. */
function RunFailure({
  scope,
  run,
  page = false,
}: {
  scope: TriggerReadScope;
  run: ManualRun["run"];
  page?: boolean;
}) {
  const answer = run.data?.status === "error" ? run.data : undefined;
  const runId = refusedRunId(answer?.error);
  const details = useMemo(
    () =>
      runId === undefined ? null : (
        <p>
          <RunLink organizationSlug={scope.organizationSlug} runId={runId}>
            View the refused run
          </RunLink>
        </p>
      ),
    [scope.organizationSlug, runId],
  );
  if (answer === undefined && !run.isError) return null;
  return (
    <FailureAlert
      page={page}
      title="Run not started"
      error={answer}
      fallback={UNCONFIRMED_RUN}
      details={details}
    />
  );
}

/** The run Hub recorded for an input or limit refusal, when it made one. */
function refusedRunId(refusal: object | undefined) {
  return refusal !== undefined && "runId" in refusal && typeof refusal.runId === "string"
    ? refusal.runId
    : undefined;
}

interface DispatchRefusal {
  message: string;
  issues?: Extract<RunNowOutcome, { status: "failed" }>["issues"];
}

interface ManualStart {
  key: string;
  input?: RunNowPayload;
}

function useManualRun(scope: TriggerReadScope, { runNow, runsScript }: Trigger) {
  const form = runNow?.eligible === true ? runNow.form : undefined;
  const start = useServerFn(runManualTrigger);
  const queryClient = useQueryClient();
  // A retry after a failed or uncertain dispatch reuses the key so it cannot start a second run.
  const delivery = useRef<{ key: string; input: string }>(undefined);
  const [asking, setAsking] = useState(false);
  const run = useMutation({
    mutationFn: ({ key, input }: ManualStart) =>
      start({ data: { ...scope, deliveryKey: key, ...(input === undefined ? {} : { input }) } }),
    onSuccess: async (result) => {
      // Hub answers a repeated key with the first answer, so only an unsettled request keeps it.
      if (result.status === "ok" || isSettledRefusal(result.error)) delivery.current = undefined;
      await queryClient.invalidateQueries({ queryKey: triggerReadRunsKey(scope) });
    },
  });
  const { mutateAsync } = run;
  const dispatch = useCallback(
    async (input?: RunNowPayload): Promise<RunNowOutcome> => {
      // Other values are another request.
      const sent = JSON.stringify(input ?? null);
      if (delivery.current?.input !== sent) {
        delivery.current = { key: crypto.randomUUID(), input: sent };
      }
      try {
        const result = await mutateAsync({
          key: delivery.current.key,
          ...(input === undefined ? {} : { input }),
        });
        if (result.status === "ok") return { status: "started" };
        const { message, issues }: DispatchRefusal = result.error;
        return { status: "failed", message, issues };
      } catch {
        return { status: "failed", message: UNCONFIRMED_RUN };
      }
    },
    [mutateAsync],
  );
  const startRun = useCallback(() => {
    // A script runs on the daemon host, so it is always confirmed first.
    if (form === undefined && !runsScript) void dispatch();
    else setAsking(true);
  }, [form, runsScript, dispatch]);
  return { run, startRun, dispatch, form, runsScript, asking, setAsking };
}

function RunNowPrompt({
  triggerId,
  runner: { run, form, runsScript, asking, setAsking, dispatch },
}: {
  triggerId: string;
  runner: ManualRun;
}) {
  if (!asking || (form === undefined && !runsScript)) return null;
  return (
    <RunNowDialog
      triggerId={triggerId}
      form={form ?? NO_INPUTS}
      script={runsScript}
      open
      busy={run.isPending}
      onOpenChange={setAsking}
      run={dispatch}
    />
  );
}

function isSettledRefusal(error: object) {
  return "code" in error && error.code !== "infrastructure_unavailable";
}

function triggerState(trigger: Trigger): TriggerState {
  if (!trigger.enabled) return { label: "Off", tone: "neutral" };
  if (trigger.noCallers && trigger.manualOnly) {
    return { label: "Blocked", tone: "warning" };
  }
  return { label: "On", tone: "success" };
}

function TriggerFacts({ trigger }: { trigger: Trigger }) {
  const rows = triggerFactsRows(trigger);
  // Its own height, or the rows spread out to match the long column beside them.
  return (
    <div className="min-w-0 self-start">
      <Section title="Facts">
        <SummaryPanel label="Trigger facts" rows={rows} inline />
      </Section>
    </div>
  );
}

const WHEN_FULL = {
  queue: "newer runs wait",
  cancel_running: "the newest cancels the running one",
  skip: "events are skipped while full",
} as const;

function triggerFactsRows(trigger: Trigger) {
  const rows = [
    { label: "Trigger ID", value: <span className="font-mono">{trigger.id}</span> },
    { label: "Provider", value: TRIGGER_PROVIDER_LABELS[trigger.provider] },
    { label: "Updated", value: <RelativeTime value={trigger.updatedAt} /> },
  ];
  if (trigger.target !== null) {
    rows.push(
      { label: "Daemon", value: <span className="font-mono">{trigger.target.daemon}</span> },
      {
        label: "Working directory",
        value: <span className="font-mono">{trigger.target.cwd}</span>,
      },
    );
  }
  if (trigger.concurrency !== null) {
    const { limit, whenFull, group } = trigger.concurrency;
    rows.push({
      label: "Runs at once",
      value: <span>{`${String(limit)}, ${WHEN_FULL[whenFull]}`}</span>,
    });
    if (group !== undefined) {
      rows.push({ label: "Counted per", value: <span className="font-mono">{group}</span> });
    }
  }
  if (trigger.blockers.length > 0) {
    rows.push({
      label: "Conversion blockers",
      value: <span className="wrap-anywhere">{trigger.blockers.join("; ")}</span>,
    });
  }
  return rows;
}
