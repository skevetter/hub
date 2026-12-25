import { useSnapshotQuery } from "../queries/index.js";
import { useServerFn } from "@tanstack/react-start";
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
import { RelativeTime } from "../components/app/relative-time.js";
import { Section } from "../components/app/section.js";
import { StatusPill } from "../components/app/status-pill.js";
import type { EntitlementChangeSource } from "../db/types.js";
import { useRouteTenant } from "../projects/context.js";
import type { UsageDashboard, UsageMeasure } from "./dashboard.js";
import { formatCost, formatTokens } from "./format.js";
import { usageSnapshot } from "./functions.js";
import { overLimit } from "./limits.js";

type Snapshot = Awaited<ReturnType<UsageDashboard["snapshot"]>>;

const LIMITS_TITLE = "Limits";
const HISTORY_TITLE = "History";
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
// Kept in step with `AGENT_USAGE_DAYS`, which the server-only dashboard module owns.
const AGENT_USAGE_TITLE = "Agent usage, last 30 days";
const AGENT_USAGE_COLUMNS: readonly DataColumn[] = [
  { header: "Trigger", fill: true },
  { header: "Runs" },
  { header: "Tokens" },
  { header: "Estimated cost", align: "end" },
];
const AGENT_USAGE_EMPTY = {
  title: "No agent runs",
  description: "Triggers that run an agent appear here with what they used.",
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

export function OrganizationUsagePanel() {
  const tenant = useRouteTenant();
  const load = useServerFn(usageSnapshot);
  const query = useSnapshotQuery({
    queryKey: ["usage", tenant.account.id, tenant.organization.id],
    queryFn: () => load({ data: { organizationSlug: tenant.organization.slug } }),
  });

  if (query.status === "pending") return <UsageLoading />;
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
  return <UsageContent snapshot={query.data} />;
}

function UsageContent({ snapshot }: { snapshot: Snapshot }) {
  const { limits } = snapshot;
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
      <Section title={AGENT_USAGE_TITLE}>
        <AgentUsage triggers={snapshot.triggers} />
      </Section>
      <Section title={HISTORY_TITLE}>
        <History history={snapshot.history} />
      </Section>
    </>
  );
}

const LIMITS_EMPTY = { title: "No limits" };

function AgentUsage({ triggers }: { triggers: Snapshot["triggers"] }) {
  return (
    <>
      <p className="mb-3 max-w-prose text-sm text-muted-foreground">
        Costs are each agent's own estimate at list prices, not a bill, and can be too high for
        custom model names. Some agents, Codex among them, report tokens but no cost.
      </p>
      <DataTable
        label="Agent usage by trigger"
        columns={AGENT_USAGE_COLUMNS}
        isEmpty={triggers.length === 0}
        empty={AGENT_USAGE_EMPTY}
      >
        {triggers.map((trigger) => (
          <DataRow key={trigger.triggerName}>
            <DataCell>{trigger.triggerName}</DataCell>
            <DataCell muted>{trigger.runs}</DataCell>
            <DataCell muted>{formatTokens(trigger)}</DataCell>
            <DataCell>
              {formatCost(trigger.costUsd)}
              {trigger.costUsd === null || trigger.runsWithoutCost === 0 ? null : (
                <span className="block text-xs text-muted-foreground">
                  {trigger.runsWithoutCost} of {trigger.runs} runs not fully reported
                </span>
              )}
            </DataCell>
          </DataRow>
        ))}
      </DataTable>
    </>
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

function UsageLoading() {
  return (
    <>
      <PageHeader title="Usage" />
      <Section title={LIMITS_TITLE}>
        <DataTableSkeleton label="Limits" columns={LIMIT_COLUMNS} />
      </Section>
      <Section title={AGENT_USAGE_TITLE}>
        <DataTableSkeleton label="Agent usage by trigger" columns={AGENT_USAGE_COLUMNS} rows={2} />
      </Section>
      <Section title={HISTORY_TITLE}>
        <DataTableSkeleton label="History" columns={HISTORY_COLUMNS} rows={2} />
      </Section>
    </>
  );
}
