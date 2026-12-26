/* oxlint-disable eslint-plugin-react-perf/jsx-no-jsx-as-prop -- a row cell passes its timestamp as the secondary slot */
import { RelativeTime } from "../components/app/relative-time.js";
import { runListState } from "../components/app/state-label.js";
import { TwoLine } from "../components/app/two-line.js";
import { recentRunsLabel, type RecentRuns } from "./recent-runs.js";

/** How the latest run went, however long ago, over when it was and how the last 24 hours went. */
export function LastTriggered({
  lastTriggered,
  recentRuns,
}: {
  lastTriggered: { status: string; queued?: true; skipped?: true; receivedAt: string } | null;
  recentRuns: RecentRuns;
}) {
  if (lastTriggered === null) return <span className="text-muted-foreground">Never run</span>;
  const state = runListState(lastTriggered.status, lastTriggered.queued, lastTriggered.skipped);
  const summary = recentRunsLabel(recentRuns, state.label);
  return (
    <TwoLine
      primary={
        <span className={state.tone === "attention" ? "text-attention-text" : undefined}>
          {state.label}
        </span>
      }
      secondary={
        <>
          <RelativeTime value={lastTriggered.receivedAt} />
          {/* Its own line: beside the time it would widen the column past the page. */}
          {summary === undefined || summary === state.label ? null : (
            <span className="block">{summary}</span>
          )}
        </>
      }
    />
  );
}
