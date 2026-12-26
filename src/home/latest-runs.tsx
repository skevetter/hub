import { Link } from "@tanstack/react-router";
import { useMemo } from "react";

import { RecordList, RecordRow } from "../components/app/record-list.js";
import { RelativeTime } from "../components/app/relative-time.js";
import { Section } from "../components/app/section.js";
import { StateBlock } from "../components/app/state-block.js";
import { runListState } from "../components/app/state-label.js";
import { TwoLine } from "../components/app/two-line.js";
import { runSourceLabel } from "../triggers/run-source-label.js";
import type { HomeSnapshot } from "./dashboard.js";

type Run = HomeSnapshot["runs"][number];

/** What the agents are doing: the newest runs, each one link away from its page. */
export function HomeLatestRuns({
  runs,
  organizationSlug,
}: {
  runs: HomeSnapshot["runs"];
  organizationSlug: string;
}) {
  const params = useMemo(() => ({ organizationSlug }), [organizationSlug]);
  const allActivity = useMemo(
    () => (
      <Link
        to="/o/$organizationSlug/activity"
        params={params}
        className="text-sm text-link underline"
      >
        All activity
      </Link>
    ),
    [params],
  );
  if (runs.length === 0) return null;
  return (
    <Section title="Latest runs" action={allActivity}>
      <RecordList label="Latest runs">
        {runs.map((run) => (
          <LatestRun key={run.id} run={run} organizationSlug={organizationSlug} />
        ))}
      </RecordList>
    </Section>
  );
}

function runDetail({ source, provider, agent, test, viaApi }: Run): string {
  const from = runSourceLabel(source, provider, { test, viaApi });
  if (agent === null) return from;
  return `${from}, ${[agent.provider, agent.model].filter(Boolean).join("/")}`;
}

function LatestRun({ run, organizationSlug }: { run: Run; organizationSlug: string }) {
  const { id, status, queued, receivedAt, triggerName } = run;
  const block = useMemo(
    () => <StateBlock state={runListState(status, queued)} />,
    [status, queued],
  );
  const time = useMemo(() => <RelativeTime value={receivedAt} />, [receivedAt]);
  const params = useMemo(() => ({ organizationSlug, runId: id }), [organizationSlug, id]);
  // The link stretches over its row, so the whole record is the target.
  const name = useMemo(
    () => (
      <Link
        to="/o/$organizationSlug/activity/$runId"
        params={params}
        className="text-link after:absolute after:inset-0 hover:underline"
      >
        {triggerName}
      </Link>
    ),
    [params, triggerName],
  );
  return (
    <RecordRow lead={block} time={time}>
      <TwoLine primary={name} secondary={runDetail(run)} />
    </RecordRow>
  );
}
