import { useCallback, useMemo, type ReactNode } from "react";
import { useSnapshotQuery } from "../queries/index.js";
import { useServerFn } from "@tanstack/react-start";
import { Link } from "@tanstack/react-router";
import { Figure, Figures } from "../components/app/figure.js";
import { SegmentedControl } from "../components/app/segmented-control.js";
import { PHONE_LINK } from "../components/app/phone-link.js";
import { DID_NOT_FINISH_FILTER } from "../triggers/run-status.js";
import {
  DataCell,
  DataRow,
  DataTable,
  DataTableSkeleton,
  type DataColumn,
} from "../components/app/data-table.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { PageAlert } from "../components/app/page-alert.js";
import { PageHeader } from "../components/app/page.js";
import { formatAbsolute, RelativeTime } from "../components/app/relative-time.js";
import { Section } from "../components/app/section.js";
import { StatusPill } from "../components/app/status-pill.js";
import type { EntitlementChangeSource } from "../db/types.js";
import { useRouteTenant } from "../projects/context.js";
import type { UsageDashboard, UsageMeasure } from "./dashboard.js";
import { costCaption, formatCost, formatCostFigure, formatTokens, NO_AGENT } from "./format.js";
import {
  DEFAULT_USAGE_RANGE,
  USAGE_RANGE_DAYS,
  USAGE_RANGES,
  usageQueryKey,
  type UsageRange,
} from "./range.js";
import { usageSnapshot } from "./functions.js";
import { overLimit } from "./limits.js";

type Snapshot = Awaited<ReturnType<UsageDashboard["snapshot"]>>;

const LIMITS_TITLE = "Limits";
const HISTORY_TITLE = "History";
const LINK = `text-link underline underline-offset-4 ${PHONE_LINK}`;
const LIMIT_COLUMNS: readonly DataColumn[] = [
  { header: "Resource", fill: true },
  { header: "Limit" },
  { header: "In use", align: "end" },
];
const HISTORY_COLUMNS: readonly DataColumn[] = [
  { header: "Change" },
  { header: "Reason", fill: true },
  { header: "Who" },
  { header: "When", align: "end" },
];
const RANGE_OPTIONS = USAGE_RANGES.map((value) => ({
  value,
  label: `${String(USAGE_RANGE_DAYS[value])} days`,
}));
const AGENT_USAGE_COLUMNS: readonly DataColumn[] = [
  { header: "Trigger", fill: true },
  { header: "Runs" },
  { header: "Did not finish" },
  { header: "Tokens" },
  { header: "Estimated cost", align: "end" },
];
const AGENT_USAGE_EMPTY = {
  title: "No runs",
  description: "Triggers that ran in this time appear here with what their agents used.",
};
const HISTORY_EMPTY = {
  title: "No changes yet",
  description: "Limit changes to this organization appear here.",
};

// Customer-facing labels — never the operator's "override" / "entitlement" vocabulary, and no
// plan language on the two sources that occur self-hosted (provisioning and limit changes).
const SOURCE_LABELS: Record<EntitlementChangeSource, string> = {
  provisioning: "Provisioned",
  plan_stamp: "Plan update",
  override: "Limit change",
};

function usageTitle(range: UsageRange): string {
  return `Runs and cost, last ${String(USAGE_RANGE_DAYS[range])} days`;
}

interface UsagePanelProps {
  range?: UsageRange;
  onRangeChange?: (range: UsageRange) => void;
}

export function OrganizationUsagePanel(props: UsagePanelProps) {
  const tenant = useRouteTenant();
  // Remounts for another organization, so the kept previous answer is always this one's.
  return <UsagePanel key={tenant.organization.id} {...props} />;
}

function UsagePanel({ range = DEFAULT_USAGE_RANGE, onRangeChange }: UsagePanelProps) {
  const tenant = useRouteTenant();
  const load = useServerFn(usageSnapshot);
  const query = useSnapshotQuery({
    queryKey: usageQueryKey(tenant.account.id, tenant.organization.id, range),
    queryFn: () => load({ data: { organizationSlug: tenant.organization.slug, range } }),
    // Another range of the same organization stays on screen while the new one is read.
    keepPrevious: true,
  });

  if (query.status === "pending") return <UsageLoading range={range} />;
  if (query.status === "error") {
    return (
      <FailureAlert
        title="Usage unavailable"
        error={query.error}
        fallback="Hub did not receive the usage snapshot. Check your connection and try again."
        onRetry={query.refetch}
      />
    );
  }
  return <UsageContent snapshot={query.data} range={range} onRangeChange={onRangeChange} />;
}

function UsageContent({
  snapshot,
  range,
  onRangeChange,
}: {
  snapshot: Snapshot;
  range: UsageRange;
  onRangeChange: ((range: UsageRange) => void) | undefined;
}) {
  const { limits } = snapshot;
  const chooseRange = useCallback(
    (value: string) => onRangeChange?.(usageRange(value)),
    [onRangeChange],
  );
  return (
    <>
      <PageHeader title="Usage" />
      <SeatOverLimitBanner seats={limits.seats} />
      <Section title={LIMITS_TITLE}>
        <DataTable label="Limits" columns={LIMIT_COLUMNS} isEmpty={false} empty={LIMITS_EMPTY}>
          <DataRow>
            <DataCell>Seats</DataCell>
            <DataCell muted>{limitLabel(limits.seats.limit)}</DataCell>
            <DataCell>{limits.seats.used}</DataCell>
          </DataRow>
          <DataRow>
            <DataCell>Members can invite</DataCell>
            <DataCell muted>
              <StatusPill tone={limits.canInviteMembers ? "success" : "neutral"} dot={false}>
                {limits.canInviteMembers ? "Allowed" : "Not allowed"}
              </StatusPill>
            </DataCell>
            <DataCell muted>—</DataCell>
          </DataRow>
          <DataRow>
            <DataCell>Executions this month</DataCell>
            <DataCell muted>{limitLabel(limits.executionsMonthly.limit)}</DataCell>
            <DataCell>{measureUsage(limits.executionsMonthly)}</DataCell>
          </DataRow>
        </DataTable>
      </Section>
      <Section title={usageTitle(range)}>
        <SegmentedControl
          label="Time range"
          value={range}
          options={RANGE_OPTIONS}
          onChange={chooseRange}
        />
        <AgentUsage snapshot={snapshot} range={range} />
      </Section>
      <Section title={HISTORY_TITLE}>
        <History history={snapshot.history} />
      </Section>
    </>
  );
}

const LIMITS_EMPTY = { title: "No limits" };

function AgentUsage({ snapshot, range }: { snapshot: Snapshot; range: UsageRange }) {
  const { triggers, totals } = snapshot;
  const organizationSlug = snapshot.organization.slug;
  return (
    <>
      <p className="max-w-prose text-sm text-muted-foreground">
        Costs are each agent's own estimate at list prices, not a bill, and can be too high for
        custom model names. Some agents, Codex among them, report tokens but no cost.
      </p>
      <UsageFigureRow totals={totals} days={USAGE_RANGE_DAYS[range]} />
      <DataTable
        label="Runs and cost by trigger"
        columns={AGENT_USAGE_COLUMNS}
        isEmpty={triggers.length === 0}
        empty={AGENT_USAGE_EMPTY}
      >
        {triggers.map((trigger) => (
          <DataRow key={trigger.triggerId ?? `${trigger.triggerName} ${trigger.lastRunAt}`}>
            <DataCell>
              <TriggerRuns trigger={trigger} organizationSlug={organizationSlug} range={range} />
              {trigger.deleted ? (
                <span className="block text-xs text-muted-foreground">
                  Deleted. Last ran {formatAbsolute(trigger.lastRunAt)}
                </span>
              ) : null}
            </DataCell>
            <DataCell muted>{trigger.runs}</DataCell>
            <DataCell muted={trigger.didNotFinish === 0}>
              <DidNotFinish trigger={trigger} organizationSlug={organizationSlug} range={range} />
            </DataCell>
            <DataCell muted>{trigger.agentRuns === 0 ? NO_AGENT : formatTokens(trigger)}</DataCell>
            <DataCell muted={trigger.agentRuns === 0}>
              {trigger.agentRuns === 0 ? NO_AGENT : formatCost(trigger.costUsd)}
              {trigger.costUsd === null || trigger.runsWithoutCost === 0 ? null : (
                <span className="block text-xs text-muted-foreground">
                  {trigger.runsWithoutCost} of {trigger.agentRuns} agent runs not fully reported
                </span>
              )}
            </DataCell>
          </DataRow>
        ))}
      </DataTable>
    </>
  );
}

function UsageFigureRow({ totals, days }: { totals: Snapshot["totals"]; days: number }) {
  const { runs, didNotFinish, agentRuns, costUsd } = totals;
  return (
    <Figures label="Totals">
      <Figure
        value={formatCostFigure(totals)}
        unit="estimated cost"
        words={agentRuns === 0 || costUsd === null}
      >
        {costCaption(days, totals)}
      </Figure>
      <Figure
        value={String(didNotFinish)}
        unit="did not finish"
        tone={didNotFinish > 0 ? "attention" : undefined}
      >
        {`Of ${String(runs)} ${runs === 1 ? "run" : "runs"} in ${String(days)} days.`}
      </Figure>
    </Figures>
  );
}

interface TriggerLinkProps {
  trigger: Snapshot["triggers"][number];
  organizationSlug: string;
  range: UsageRange;
}

/** The Activity list of this trigger's runs over the same range. */
function ActivityLink({
  organizationSlug,
  triggerId,
  range,
  status,
  label,
  children,
}: {
  organizationSlug: string;
  triggerId: string;
  range: UsageRange;
  status?: typeof DID_NOT_FINISH_FILTER;
  label?: string;
  children: ReactNode;
}) {
  const params = useMemo(() => ({ organizationSlug }), [organizationSlug]);
  const search = useMemo(() => ({ trigger: triggerId, range, status }), [triggerId, range, status]);
  return (
    <Link
      to="/o/$organizationSlug/activity"
      params={params}
      search={search}
      aria-label={label}
      className={LINK}
    >
      {children}
    </Link>
  );
}

function TriggerRuns({ trigger, organizationSlug, range }: TriggerLinkProps) {
  if (trigger.triggerId === null) return trigger.triggerName;
  return (
    <ActivityLink organizationSlug={organizationSlug} triggerId={trigger.triggerId} range={range}>
      {trigger.triggerName}
    </ActivityLink>
  );
}

function DidNotFinish({ trigger, organizationSlug, range }: TriggerLinkProps) {
  if (trigger.didNotFinish === 0 || trigger.triggerId === null) return trigger.didNotFinish;
  return (
    <ActivityLink
      organizationSlug={organizationSlug}
      triggerId={trigger.triggerId}
      range={range}
      status={DID_NOT_FINISH_FILTER}
      label={`${String(trigger.didNotFinish)} of ${trigger.triggerName} did not finish`}
    >
      {trigger.didNotFinish}
    </ActivityLink>
  );
}

/**
 * Grandfathering means an over-limit organization keeps everything it has and only loses the
 * ability to grow. This renders on self-hosted too, so the copy names the limit and stays silent
 * on remedies — the Billing page owns any upgrade call to action, and a self-hosted limit is the
 * operator's to raise. Renders nothing while within the seat limit.
 */
function SeatOverLimitBanner({ seats }: { seats: UsageMeasure }) {
  if (!overLimit(seats)) return null;
  return (
    <PageAlert title="You're over your seat limit">
      <p>
        You have {seats.used} seats in use, but your limit is {seats.limit}.
      </p>
      <p>
        Your existing seats are kept — nothing was removed. You can't add more until you're within
        the limit.
      </p>
    </PageAlert>
  );
}

function History({ history }: { history: Snapshot["history"] }) {
  return (
    <DataTable
      label="History"
      columns={HISTORY_COLUMNS}
      isEmpty={history.length === 0}
      empty={HISTORY_EMPTY}
    >
      {history.map((entry) => (
        <DataRow key={entry.id}>
          <DataCell>{SOURCE_LABELS[entry.source]}</DataCell>
          <DataCell muted>{entry.reason ?? "—"}</DataCell>
          <DataCell muted>{entry.actorName ?? "System"}</DataCell>
          <DataCell muted>
            <RelativeTime value={entry.createdAt} />
          </DataCell>
        </DataRow>
      ))}
    </DataTable>
  );
}

function limitLabel(limit: number | null): string {
  return limit === null ? "Unlimited" : String(limit);
}

function measureUsage(measure: UsageMeasure): string {
  return measure.limit === null ? String(measure.used) : `${measure.used}/${measure.limit}`;
}

function UsageLoading({ range }: { range: UsageRange }) {
  return (
    <>
      <PageHeader title="Usage" />
      <Section title={LIMITS_TITLE}>
        <DataTableSkeleton label="Limits" columns={LIMIT_COLUMNS} />
      </Section>
      <Section title={usageTitle(range)}>
        <DataTableSkeleton
          label="Runs and cost by trigger"
          columns={AGENT_USAGE_COLUMNS}
          rows={2}
        />
      </Section>
      <Section title={HISTORY_TITLE}>
        <DataTableSkeleton label="History" columns={HISTORY_COLUMNS} rows={2} />
      </Section>
    </>
  );
}

function usageRange(value: string): UsageRange {
  return USAGE_RANGES.find((range) => range === value) ?? DEFAULT_USAGE_RANGE;
}
