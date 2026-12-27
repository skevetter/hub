import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useServerFn } from "@tanstack/react-start";
import { EmptyState } from "../components/app/empty-state.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { Figure, Figures } from "../components/app/figure.js";
import { LoadingLine } from "../components/app/loading.js";
import { RecordList, RecordRow } from "../components/app/record-list.js";
import { RelativeTime } from "../components/app/relative-time.js";
import { Section } from "../components/app/section.js";
import { StateBlock } from "../components/app/state-block.js";
import { runListState } from "../components/app/state-label.js";
import { PHONE_LINK } from "../components/app/phone-link.js";
import { TwoLine } from "../components/app/two-line.js";
import { RunDuration, sentenceCase } from "./activity-table.js";
import { runSourceLabel } from "./run-source-label.js";
import { respondOk, type Result } from "../contract/respond.js";
import { useSnapshotQuery } from "../queries/index.js";
import { triggerActivityPage, type TriggerActivityPage } from "./functions.js";
import { summarizeRecentRuns, type RecentRuns } from "./recent-runs.js";

export interface TriggerReadScope {
  organizationSlug: string;
  triggerId: string;
}

type RunRow = TriggerActivityPage["activity"][number];

interface TriggerRuns {
  recent: RunRow[];
  counts: RecentRuns;
}

export function triggerReadRunsKey({ organizationSlug, triggerId }: TriggerReadScope) {
  return ["activity", organizationSlug, "trigger-read", triggerId] as const;
}

export function TriggerReadRuns(scope: TriggerReadScope) {
  const load = useServerFn(triggerActivityPage);
  const snapshot = useSnapshotQuery({
    queryKey: triggerReadRunsKey(scope),
    queryFn: ({ signal }) => readTriggerRuns(load, scope, signal),
  });
  return (
    <Section title="Recent runs">
      {snapshot.data === undefined ? null : <DailyFigures counts={snapshot.data.counts} />}
      <TriggerRunsContent snapshot={snapshot} organizationSlug={scope.organizationSlug} />
    </Section>
  );
}

/** How the last 24 hours went, set big. Nothing to count means nothing is set. */
function DailyFigures({ counts: { total, failed } }: { counts: RecentRuns }) {
  if (total === 0) return null;
  return (
    <Figures label="Runs in the last 24 hours">
      <Figure value={String(total)} unit={total === 1 ? "run" : "runs"}>
        In the last 24 hours.
      </Figure>
      <Figure
        value={String(failed)}
        unit="did not finish"
        tone={failed > 0 ? "attention" : undefined}
      >
        {failed === 0 ? "Nothing to check." : "Failed or timed out."}
      </Figure>
    </Figures>
  );
}

function TriggerRunsContent({
  snapshot,
  organizationSlug,
}: {
  snapshot: ReturnType<typeof useSnapshotQuery<TriggerRuns>>;
  organizationSlug: string;
}) {
  if (snapshot.status === "pending") return <LoadingLine>Loading recent runs</LoadingLine>;
  if (snapshot.status === "error") {
    return (
      <FailureAlert
        title="Recent runs unavailable"
        error={snapshot.error}
        fallback="Hub couldn't load recent runs."
        onRetry={snapshot.refetch}
      />
    );
  }
  if (snapshot.data.recent.length === 0) return <EmptyState title="No runs yet" />;
  return (
    <RecordList label="Recent runs">
      {snapshot.data.recent.map((run) => (
        <TriggerRun key={run.id} run={run} organizationSlug={organizationSlug} />
      ))}
    </RecordList>
  );
}

function TriggerRun({ run, organizationSlug }: { run: RunRow; organizationSlug: string }) {
  const lead = runBlock(run);
  const link = recentRunLink(organizationSlug, run);
  const outcome = runOutcome(run);
  return (
    <RecordRow lead={lead}>
      <TwoLine primary={link} {...(outcome === null ? {} : { secondary: outcome })} />
    </RecordRow>
  );
}

function runBlock(run: RunRow) {
  return <StateBlock state={runListState(run.status, run.queued, run.skipped)} />;
}

function durationLead(run: RunRow): string {
  if (run.queued) return "Waiting for ";
  return run.status === "running" ? "Running for " : "Took ";
}

/** How long it took where that is known, and why it was lost if an outage lost it. */
function runOutcome(run: RunRow) {
  const timed = run.status !== "rejected" && (run.status === "running" || run.completedAt !== null);
  if (!timed && run.missed === undefined) return null;
  return (
    <>
      {timed ? (
        <>
          {durationLead(run)}
          <RunDuration run={run} />
        </>
      ) : null}
      {run.missed === undefined ? null : `. ${sentenceCase(run.missed)}`}
    </>
  );
}

/** Named by what started it and when, so no two rows read the same. */
function recentRunLink(organizationSlug: string, run: RunRow) {
  return (
    <RunLink organizationSlug={organizationSlug} runId={run.id}>
      <span>
        {runSourceLabel(run.source, run.provider, run)}, <RelativeTime value={run.receivedAt} />
      </span>
    </RunLink>
  );
}

export function RunLink({
  organizationSlug,
  runId,
  children,
}: {
  organizationSlug: string;
  runId: string;
  children: ReactNode;
}) {
  const params = runLinkParams(organizationSlug, runId);
  return (
    <Link
      className={`underline underline-offset-2 ${PHONE_LINK}`}
      to="/o/$organizationSlug/activity/$runId"
      params={params}
    >
      {children}
    </Link>
  );
}

function runLinkParams(organizationSlug: string, runId: string) {
  return { organizationSlug, runId };
}

async function readTriggerRuns(
  load: (
    options: Parameters<typeof triggerActivityPage>[0],
  ) => Promise<Result<TriggerActivityPage>>,
  { organizationSlug, triggerId }: TriggerReadScope,
  signal: AbortSignal,
): Promise<Result<TriggerRuns>> {
  const data = { organizationSlug, trigger: triggerId };
  const [latest, daily] = await Promise.all([
    load({ data: { ...data, limit: 10 }, signal }),
    readDailyRuns((cursor) =>
      load({ data: { ...data, range: "24h", limit: 100, cursor }, signal }),
    ),
  ]);
  if (latest.status === "error") return latest;
  if (daily.status === "error") return daily;
  return respondOk({ recent: latest.data.activity, counts: daily.data });
}

async function readDailyRuns(
  load: (cursor?: string) => Promise<Result<TriggerActivityPage>>,
): Promise<Result<RecentRuns>> {
  const now = new Date();
  const runs = new Map<string, RunRow>();
  const cursors = new Set<string>();
  let cursor: string | null | undefined;
  do {
    const page = await load(cursor ?? undefined);
    if (page.status === "error") return page;
    for (const run of page.data.activity) runs.set(run.id, run);
    cursor = page.data.nextCursor;
    if (cursor === null || cursors.has(cursor)) break;
    cursors.add(cursor);
  } while (cursor !== null);
  return respondOk(summarizeRecentRuns([...runs.values()], now));
}
