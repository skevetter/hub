import { DataCell, DataRow, DataTable } from "../components/app/data-table.js";
import { Duration } from "../components/app/duration.js";
import { RelativeTime } from "../components/app/relative-time.js";
import { PHONE_LINK } from "../components/app/phone-link.js";
import { StateBlock } from "../components/app/state-block.js";
import { runListState } from "../components/app/state-label.js";
import { TwoLine } from "../components/app/two-line.js";
import { ProviderGlyph } from "../connections/provider-glyph.js";
import { runSourceLabel } from "./run-source-label.js";
import type { TriggerActivityPage } from "./functions.js";
import type { ComponentProps } from "react";

export const ACTIVITY_COLUMNS = [
  { header: "Status", lead: true },
  { header: "Trigger", fill: true, wrap: true },
  { header: "Source", fill: true, className: "hidden sm:table-cell" },
  { header: "Took" },
  { header: "Received" },
];
const EMPTY_ACTIVITY = { title: "No activity" };

export function TriggerActivityTable({
  activity,
  organizationSlug,
  empty = EMPTY_ACTIVITY,
}: {
  activity: TriggerActivityPage["activity"];
  organizationSlug: string;
  empty?: ComponentProps<typeof DataTable>["empty"] | undefined;
}) {
  return (
    <DataTable
      label="Trigger activity"
      columns={ACTIVITY_COLUMNS}
      isEmpty={activity.length === 0}
      empty={empty}
    >
      {activity.map((run) => (
        <DataRow key={run.id}>
          <DataCell>
            <StateBlock state={runListState(run.status, run.queued, run.skipped)} />
          </DataCell>
          <DataCell>
            <a
              href={`/o/${encodeURIComponent(organizationSlug)}/activity/${encodeURIComponent(run.id)}`}
              className={`text-link hover:underline ${PHONE_LINK}`}
            >
              {run.triggerName}
            </a>
            {run.repo === null ? null : <div className="text-muted-foreground">{run.repo}</div>}
            {run.missed === undefined ? null : (
              <div className="text-muted-foreground">{sentenceCase(run.missed)}</div>
            )}
          </DataCell>
          <DataCell>
            <div className="flex items-center gap-2">
              <ProviderGlyph provider={run.provider} source={run.source} />
              <TwoLine
                primary={
                  run.payloadExpiredAt == null
                    ? ((run.test ? undefined : run.webhookSummary?.headline) ??
                      runSourceLabel(run.source, run.provider, run))
                    : "Run payload expired"
                }
                {...(run.webhookSummary?.prompt === undefined
                  ? {}
                  : { secondary: run.webhookSummary.prompt })}
              />
            </div>
          </DataCell>
          <DataCell>
            <RunDuration run={run} />
          </DataCell>
          <DataCell muted>
            <RelativeTime value={run.receivedAt} />
          </DataCell>
        </DataRow>
      ))}
    </DataTable>
  );
}

export function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A running run counts up. A rejected one never ran, and one with no recorded end says nothing. */
export function RunDuration({ run }: { run: TriggerActivityPage["activity"][number] }) {
  const running = run.status === "running";
  if (run.status === "rejected" || (!running && run.completedAt === null))
    return <span className="text-muted-foreground">-</span>;
  return (
    <Duration
      startedAt={run.startedAt}
      completedAt={run.completedAt}
      durationMs={null}
      running={running}
    />
  );
}
