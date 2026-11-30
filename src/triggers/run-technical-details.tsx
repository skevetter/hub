import { useMemo, useState } from "react";
import { Disclosure } from "../components/app/disclosure.js";
import { SummaryPanel } from "../components/app/summary-panel.js";
import { ProviderGlyph } from "../connections/provider-glyph.js";
import type { RunDetailSnapshot } from "./run-events.js";
import { activityCounts, type TimelineRow } from "./run-timeline-view.js";

export function runActivityLabel(run: RunDetailSnapshot["run"], rows: readonly TimelineRow[]) {
  const counts = run.payloadSummary?.timelineCounts;
  if (counts == null) return activityCounts(rows);
  return `${counts.events} timeline events (${counts.dropped} dropped)`;
}

/** The identifiers and counts support work needs, kept out of the facts a reader scans. */
export function RunTechnicalDetails({
  run,
  rows,
}: {
  run: RunDetailSnapshot["run"];
  rows: readonly TimelineRow[];
}) {
  const [open, setOpen] = useState(false);
  const rowList = useMemo(() => technicalRows(run, rows), [run, rows]);
  return (
    <Disclosure
      id="run-technical-details"
      open={open}
      onOpenChange={setOpen}
      title="Technical details"
    >
      <SummaryPanel label="Technical details" inline rows={rowList} />
    </Disclosure>
  );
}

function technicalRows(run: RunDetailSnapshot["run"], rows: readonly TimelineRow[]) {
  return [
    {
      label: "Source",
      value: (
        <span className="flex items-center gap-2">
          <ProviderGlyph provider={run.provider} source={run.source} />
          <span className="font-mono">{run.source}</span>
        </span>
      ),
    },
    { label: "Run ID", value: <span className="font-mono">{run.id}</span> },
    { label: "Activity", value: runActivityLabel(run, rows) },
  ];
}
