import { useMemo, useState } from "react";
import { Disclosure } from "../components/app/disclosure.js";
import { SummaryPanel } from "../components/app/summary-panel.js";
import { ProviderGlyph } from "../connections/provider-glyph.js";
import type { RunDetailSnapshot } from "./run-events.js";
import { progressMessageIsSetting, progressMessageLabel } from "./run-progress-message.js";
import { activityCounts, type TimelineRow } from "./run-timeline-view.js";

function runActivityLabel(run: RunDetailSnapshot["run"], rows: readonly TimelineRow[]) {
  const counts = run.payloadSummary?.timelineCounts;
  if (counts == null) return activityCounts(rows);
  return `${counts.events} timeline events (${counts.dropped} dropped)`;
}

/** The identifiers and counts support work needs, kept out of the facts a reader scans. */
export function RunTechnicalDetails({
  detail,
  rows,
}: {
  detail: RunDetailSnapshot;
  rows: readonly TimelineRow[];
}) {
  const [open, setOpen] = useState(false);
  const rowList = useMemo(() => technicalRows(detail, rows), [detail, rows]);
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

function technicalRows(detail: RunDetailSnapshot, rows: readonly TimelineRow[]) {
  const { run } = detail;
  return [
    {
      label: "Source",
      value: (
        <span className="flex items-center gap-2">
          <span className="shrink-0">
            <ProviderGlyph provider={run.provider} source={run.source} />
          </span>
          <span className="min-w-0 font-mono wrap-anywhere">{run.source}</span>
        </span>
      ),
    },
    ...(progressMessageIsSetting(detail)
      ? [{ label: "Progress message", value: progressMessageLabel(detail) }]
      : []),
    { label: "Run ID", value: <span className="font-mono">{run.id}</span> },
    { label: "Activity", value: runActivityLabel(run, rows) },
  ];
}
