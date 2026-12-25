import { useMemo } from "react";
import { Link } from "@tanstack/react-router";

import { Figure, Figures } from "../components/app/figure.js";
import { PHONE_LINK } from "../components/app/phone-link.js";
import { FAILED_RUN_FILTER } from "../triggers/run-status.js";
import type { HomeSnapshot } from "./dashboard.js";
import { needsYou, type NeedsYou } from "./needs-you.js";

const FAILED_RUNS_SEARCH = { status: FAILED_RUN_FILTER } as const;

const LINK = `text-link underline underline-offset-4 ${PHONE_LINK}`;

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

export function HomeNeedsYou({ data }: { data: HomeSnapshot }) {
  const found = needsYou(data);
  const organizationSlug = data.organization.slug;
  const params = useMemo(() => ({ organizationSlug }), [organizationSlug]);
  return (
    <Figures label="Needs you" columns={5}>
      <ApprovalsFigure found={found} params={params} />
      <FailingFigure found={found} params={params} />
      <AppsFigure found={found} params={params} />
      <DaemonsFigure found={found} params={params} />
      <StoppedFigure found={found} params={params} />
    </Figures>
  );
}

interface FigureProps {
  found: NeedsYou;
  params: { organizationSlug: string };
}

/** How many waiting runs are linked by name before the rest are only counted. */
const LISTED_APPROVALS = 3;

function ApprovalsFigure({ found: { approvals }, params }: FigureProps) {
  const more = approvals.length - LISTED_APPROVALS;
  return (
    <Figure
      value={String(approvals.length)}
      unit={plural(approvals.length, "run to approve", "runs to approve")}
      tone={approvals.length > 0 ? "attention" : undefined}
    >
      {approvals.length === 0 ? (
        "Nothing waiting on you."
      ) : (
        <>
          {approvals.slice(0, LISTED_APPROVALS).map(({ runId, triggerName }) => (
            <RunLink
              key={runId}
              organizationSlug={params.organizationSlug}
              runId={runId}
              name={triggerName}
            />
          ))}
          {more > 0 ? `and ${String(more)} more` : null}
        </>
      )}
    </Figure>
  );
}

function RunLink({
  organizationSlug,
  runId,
  name,
}: {
  organizationSlug: string;
  runId: string;
  name: string;
}) {
  const params = useMemo(() => ({ organizationSlug, runId }), [organizationSlug, runId]);
  return (
    <Link to="/o/$organizationSlug/activity/$runId" params={params} className={`mr-2 ${LINK}`}>
      {name}
    </Link>
  );
}

function FailingFigure({ found: { failing }, params }: FigureProps) {
  return (
    <Figure
      value={String(failing)}
      unit={plural(failing, "trigger failing", "triggers failing")}
      tone={failing > 0 ? "attention" : undefined}
    >
      {failing === 0 ? (
        "Last runs all finished."
      ) : (
        <Link
          to="/o/$organizationSlug/activity"
          params={params}
          search={FAILED_RUNS_SEARCH}
          className={LINK}
        >
          Review runs
        </Link>
      )}
    </Figure>
  );
}

function AppsFigure({ found: { unauthorizedApps }, params }: FigureProps) {
  const count = unauthorizedApps.length;
  return (
    <Figure
      value={String(count)}
      unit={plural(count, "app to authorize", "apps to authorize")}
      tone={count > 0 ? "attention" : undefined}
    >
      {count === 0 ? (
        "All apps authorized."
      ) : (
        <>
          {unauthorizedApps.join(", ")}.{" "}
          <Link to="/o/$organizationSlug/connections" params={params} className={LINK}>
            Open connections
          </Link>
        </>
      )}
    </Figure>
  );
}

function daemonProblems({ offline, cannotExecute }: NeedsYou["daemons"]): string {
  return [
    offline > 0 ? `${String(offline)} offline` : null,
    cannotExecute > 0 ? `${String(cannotExecute)} connected but cannot run agents` : null,
  ]
    .filter((part) => part !== null)
    .join(", ");
}

function DaemonsFigure({ found: { daemons }, params }: FigureProps) {
  return (
    <Figure
      value={String(daemons.total)}
      unit={plural(daemons.total, "daemon to check", "daemons to check")}
      tone={daemons.total > 0 ? "attention" : undefined}
    >
      {daemons.total === 0 ? (
        "All daemons ready."
      ) : (
        <>
          {daemonProblems(daemons)}.{" "}
          <Link to="/o/$organizationSlug/daemons" params={params} className={LINK}>
            View daemons
          </Link>
        </>
      )}
    </Figure>
  );
}

function TriggerLink({
  organizationSlug,
  triggerId,
}: {
  organizationSlug: string;
  triggerId: string;
}) {
  const params = useMemo(() => ({ organizationSlug, triggerId }), [organizationSlug, triggerId]);
  return (
    <Link to="/o/$organizationSlug/triggers/$triggerId" params={params} className={LINK}>
      Open trigger
    </Link>
  );
}

function StoppedFigure({ found: { stopped }, params }: FigureProps) {
  const [first] = stopped;
  return (
    <Figure
      value={String(stopped.length)}
      unit="stopped matching"
      tone={first === undefined ? undefined : "attention"}
    >
      {first === undefined ? (
        "All triggers matching."
      ) : (
        <>
          {first.name} matched {String(first.previousMatches)} the week before and none since
          {stopped.length > 1 ? `, and ${String(stopped.length - 1)} more` : ""}.{" "}
          {stopped.length === 1 ? (
            <TriggerLink organizationSlug={params.organizationSlug} triggerId={first.id} />
          ) : (
            <Link to="/o/$organizationSlug/triggers" params={params} className={LINK}>
              View triggers
            </Link>
          )}
        </>
      )}
    </Figure>
  );
}
