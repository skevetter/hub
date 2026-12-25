import { getRouteApi, Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { DataCell, DataRow, DataTable } from "../../components/app/data-table.js";
import type { PageSize } from "../../components/app/page-size.js";
import type { RowSelection } from "../../components/app/selection.js";
import { StateBlock } from "../../components/app/state-block.js";
import { enabledState } from "../../components/app/state-label.js";
import { statusLabel } from "../../components/app/status-pill.js";
import { TwoLine } from "../../components/app/two-line.js";
import { Button } from "../../components/ui/button.js";
import { ProviderGlyph } from "../../connections/provider-glyph.js";
import { triggerSecondaryLine } from "../script-fields.js";
import { LastTriggered } from "../last-triggered.js";
import { LIST_PROVIDER_LABELS } from "../list-providers.js";
import type { TriggerSearch } from "../trigger-query.js";
import type { BrowserTrigger } from "../editor/state.js";
import type { TriggerListProps } from "./panel.js";

export const TRIGGER_COLUMNS = [
  { header: "Status", lead: true },
  // From 1280 px the Target column joins and the table has no spare width. Without a floor the
  // shortfall is shared by every flexible column, so a long name or the longest event kind loses
  // a pixel to the font's metrics. The floors make the Target column take the cut instead.
  { header: "Trigger", fill: true, className: "xl:min-w-71" },
  { header: "Event", fill: true, className: "hidden md:table-cell xl:min-w-67" },
  { header: "Target", fill: true, className: "hidden xl:table-cell" },
  { header: "Last run" },
] as const;

export const LIST_HEADING_ID = "triggers-title";

export const LIST_FILTERS_ID = "triggers-filters";

export const NO_FILTERED_TRIGGERS = "No triggers match these filters";

export const triggerListRoute = getRouteApi("/_shell/o/$organizationSlug/triggers/");

export function TriggerListTable({
  data,
  organizationSlug,
  search,
  filtered,
  clear,
  selection,
}: Pick<TriggerListProps, "data" | "organizationSlug" | "search"> & {
  filtered: boolean;
  clear: ReactNode;
  /** Set for a reader who may change triggers. */
  selection?: ((trigger: BrowserTrigger) => RowSelection) | undefined;
}) {
  const read = (triggerId: string) => ({
    to: "/o/$organizationSlug/triggers/$triggerId" as const,
    params: { organizationSlug, triggerId },
    state: { triggerListSearch: search },
  });
  return (
    <DataTable
      label="Triggers"
      columns={TRIGGER_COLUMNS}
      isEmpty={data.triggers.length === 0}
      selectable={selection !== undefined}
      empty={
        filtered
          ? { title: NO_FILTERED_TRIGGERS, action: clear }
          : emptyTriggers({
              organizationSlug,
              noDaemons: data.daemons.length === 0,
              canManage: data.canManage,
            })
      }
    >
      {data.triggers.map((trigger) => (
        <TriggerListRow
          key={trigger.id}
          trigger={trigger}
          target={read(trigger.id)}
          selection={selection?.(trigger)}
        />
      ))}
    </DataTable>
  );
}

/** With no daemon, the way forward is the Daemons page, said where the list would be. */
function emptyTriggers({
  organizationSlug,
  noDaemons,
  canManage,
}: {
  organizationSlug: string;
  noDaemons: boolean;
  canManage: boolean;
}) {
  if (!canManage) {
    return {
      title: "No triggers",
      description: "No triggers have been created in this organization yet.",
    };
  }
  if (!noDaemons) {
    return {
      title: "No triggers",
      description: "Connect a provider and daemon, then create your first trigger.",
    };
  }
  return {
    title: "No triggers",
    description:
      "Triggers need a daemon that can run agents. Connect one, then create your first trigger.",
    action: (
      <Button asChild variant="outline" size="sm">
        <Link to="/o/$organizationSlug/daemons" params={{ organizationSlug }}>
          Go to Daemons
        </Link>
      </Button>
    ),
  };
}

interface TriggerRowTarget {
  to: "/o/$organizationSlug/triggers/$triggerId";
  params: { organizationSlug: string; triggerId: string };
  state: { triggerListSearch: TriggerSearch };
}

function TriggerListRow({
  trigger,
  target,
  selection,
}: {
  trigger: BrowserTrigger;
  target: TriggerRowTarget;
  selection: RowSelection | undefined;
}) {
  const navigate = triggerListRoute.useNavigate();
  return (
    <DataRow
      selection={selection}
      onSelect={() => {
        void navigate(target);
      }}
    >
      <DataCell>
        <StateBlock state={enabledState(trigger.enabled)} />
      </DataCell>
      <DataCell>
        <span className="flex items-center gap-3">
          <span
            className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted text-foreground"
            role="img"
            aria-label={`${trigger.provider} provider`}
          >
            <ProviderGlyph provider={trigger.provider} />
          </span>
          <TwoLine
            primary={
              <Link
                {...target}
                title={trigger.name}
                className="hover:underline"
                onClick={(event) => event.stopPropagation()}
              >
                {trigger.name}
              </Link>
            }
            secondary={trigger.description ?? triggerSecondaryLine(trigger)}
          />
        </span>
      </DataCell>
      <DataCell>
        <TriggerEvent trigger={trigger} />
      </DataCell>
      <DataCell>
        {trigger.target === null ? (
          <span className="text-muted-foreground">Advanced configuration</span>
        ) : (
          <TwoLine path primary={trigger.target.daemon} secondary={trigger.target.cwd} />
        )}
      </DataCell>
      <DataCell>
        <LastTriggered lastTriggered={trigger.lastTriggered} recentRuns={trigger.recentRuns} />
      </DataCell>
    </DataRow>
  );
}

export function triggerListAnnouncement(
  { state, provider, q }: TriggerSearch,
  size: PageSize,
  summary: string,
) {
  return [
    summary,
    `Rows per page ${size}`,
    state === undefined ? undefined : `State ${statusLabel(state)}`,
    provider === undefined ? undefined : `Provider ${LIST_PROVIDER_LABELS[provider]}`,
    q === undefined ? undefined : `Name contains ${q}`,
  ]
    .filter((detail) => detail !== undefined)
    .join(". ");
}

export function triggerPageTarget(
  organizationSlug: string,
  search: TriggerSearch,
  cursor?: string,
) {
  return {
    to: "/o/$organizationSlug/triggers" as const,
    params: { organizationSlug },
    search: { ...search, cursor },
  };
}

function TriggerEvent({ trigger }: { trigger: BrowserTrigger }) {
  const { kind, detail } = trigger.eventSummary;
  return <TwoLine primary={kind} {...(detail === undefined ? {} : { secondary: detail })} />;
}
