import { useSnapshotQuery } from "../../queries/index.js";
import { Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { Plus } from "lucide-react";
import { useCallback } from "react";
import { DataTableSkeleton } from "../../components/app/data-table.js";
import { FailureAlert, WarningAlert } from "../../components/app/failure-alert.js";
import { ClearListFilters } from "../../components/app/list-filters.js";
import { LIST_RESULT_ACTION } from "../../components/app/list-result-announcement.js";
import { DEFAULT_PAGE_SIZE, type PageSize } from "../../components/app/page-size.js";
import { PageHeader } from "../../components/app/page.js";
import {
  FocusWhenControlsLeave,
  hasListControls,
  Pagination,
  type PaginationTarget,
} from "../../components/app/pagination.js";
import { usePageSizePreference } from "../../components/app/use-page-size-preference.js";
import { Button } from "../../components/ui/button.js";
import { useRouteTenant } from "../../projects/context.js";
import { triggerListPage, type TriggerListPage } from "../functions.js";
import { NotificationStatusCard } from "../notification-status-card.js";
import { triggerPageKey, type TriggerSearch } from "../trigger-query.js";
import {
  LIST_FILTERS_ID,
  LIST_HEADING_ID,
  NO_FILTERED_TRIGGERS,
  TRIGGER_COLUMNS,
  TriggerListTable,
  triggerListAnnouncement,
  triggerListRoute,
  triggerPageTarget,
} from "./table.js";
import { TriggerBulkBar, TriggerBulkOutcome, useTriggerBulk } from "./bulk.js";
import { TriggerListFilters } from "./filters.js";
import { TriggerLoadError } from "../editor/panel.js";

export function TriggersPanel() {
  const tenant = useRouteTenant();
  const organizationSlug = tenant.organization.slug;
  const search = triggerListRoute.useSearch();
  const navigate = triggerListRoute.useNavigate();
  const load = useServerFn(triggerListPage);
  const snapshot = useSnapshotQuery({
    queryKey: triggerPageKey(organizationSlug, search),
    queryFn: () => load({ data: { organizationSlug, ...search } }),
  });
  const changeSize = useCallback(
    (size: PageSize, replace = false) => {
      void navigate({
        search: (previous) => ({ ...previous, size, cursor: undefined }),
        state: replace ? {} : LIST_RESULT_ACTION,
        replace,
      });
    },
    [navigate],
  );
  usePageSizePreference(search.size, tenant.account.id, changeSize);
  if (snapshot.status === "pending") {
    return (
      <>
        <PageHeader title="Triggers" />
        <DataTableSkeleton label="Triggers" columns={TRIGGER_COLUMNS} />
      </>
    );
  }
  if (snapshot.status === "error") {
    return (
      <>
        <PageHeader title="Triggers" />
        <TriggerLoadError error={snapshot.error} onRetry={snapshot.refetch} />
      </>
    );
  }
  const data = snapshot.data;
  return (
    <TriggerList
      data={data}
      organizationSlug={organizationSlug}
      search={search}
      accountId={tenant.account.id}
      changeSize={changeSize}
      refreshFailure={snapshot.refreshFailure}
      refetch={snapshot.refetch}
    />
  );
}

export interface TriggerListProps {
  data: TriggerListPage;
  organizationSlug: string;
  search: TriggerSearch;
  accountId: string;
  changeSize: (size: PageSize, replace?: boolean) => void;
  refreshFailure: { message: string | null } | null;
  refetch: () => void;
}

function TriggerList({
  data,
  organizationSlug,
  search,
  accountId,
  changeSize,
  refreshFailure,
  refetch,
}: TriggerListProps) {
  const editor = (triggerId: string) => ({
    to: "/o/$organizationSlug/triggers/$triggerId/edit" as const,
    params: { organizationSlug, triggerId },
    search,
  });
  return (
    <>
      <PageHeader id={LIST_HEADING_ID} title="Triggers">
        {data.canManage ? (
          <Button asChild>
            <Link {...editor("new")}>
              <Plus aria-hidden="true" /> New trigger
            </Link>
          </Button>
        ) : null}
      </PageHeader>
      <div className="grid gap-6">
        <TriggerListNotices
          data={data}
          organizationSlug={organizationSlug}
          filtered={hasTriggerFilters(search)}
          refreshFailure={refreshFailure}
          refetch={refetch}
        />
        <TriggerListResults
          data={data}
          organizationSlug={organizationSlug}
          search={search}
          accountId={accountId}
          changeSize={changeSize}
        />
      </div>
    </>
  );
}

function TriggerListNotices({
  data,
  organizationSlug,
  filtered,
  refreshFailure,
  refetch,
}: Pick<TriggerListProps, "data" | "organizationSlug" | "refreshFailure" | "refetch"> & {
  filtered: boolean;
}) {
  return (
    <>
      {data.daemons.length === 0 && (data.triggers.length > 0 || filtered) ? (
        <WarningAlert
          title="Add a daemon first"
          action={
            data.canManage ? (
              <Button asChild variant="outline" size="sm">
                <Link to="/o/$organizationSlug/daemons" params={{ organizationSlug }}>
                  Go to Daemons
                </Link>
              </Button>
            ) : undefined
          }
        >
          <p>Triggers need a daemon that can run agents.</p>
        </WarningAlert>
      ) : null}
      {data.notifications === undefined ? null : (
        <NotificationStatusCard status={data.notifications} />
      )}
      {refreshFailure === null ? null : (
        <FailureAlert
          title="Triggers may be out of date"
          error={refreshFailure.message}
          fallback="Hub couldn't refresh this organization's triggers."
          onRetry={refetch}
        />
      )}
    </>
  );
}

function hasTriggerFilters({ state, provider, q }: TriggerSearch): boolean {
  return state !== undefined || provider !== undefined || q !== undefined;
}

function TriggerListResults({
  data,
  organizationSlug,
  search,
  accountId,
  changeSize,
}: Omit<TriggerListProps, "refreshFailure" | "refetch">) {
  const filtered = hasTriggerFilters(search);
  const newer =
    data.previousCursor === null
      ? null
      : triggerPageTarget(organizationSlug, search, data.previousCursor);
  const older =
    data.nextCursor === null ? null : triggerPageTarget(organizationSlug, search, data.nextCursor);
  const controls = hasListControls({ rows: data.triggers.length, filtered, newer, older });
  const bulk = useTriggerBulk({
    organizationSlug,
    page: JSON.stringify(search),
    triggers: data.triggers,
  });
  const clear = (
    <ClearListFilters
      target={triggerPageTarget(organizationSlug, { size: search.size })}
      focusId={LIST_FILTERS_ID}
    />
  );
  return (
    <div>
      <FocusWhenControlsLeave controls={controls} fallbackFocusId={LIST_HEADING_ID} />
      {controls ? (
        <TriggerListFilters search={search}>
          {filtered && data.triggers.length > 0 ? clear : null}
        </TriggerListFilters>
      ) : null}
      <TriggerBulkOutcome bulk={bulk} />
      {data.canManage ? <TriggerBulkBar bulk={bulk} /> : null}
      <TriggerListTable
        selection={data.canManage ? bulk.rowSelection : undefined}
        data={data}
        organizationSlug={organizationSlug}
        search={search}
        filtered={filtered}
        clear={clear}
      />
      {controls ? (
        <TriggerListPager
          pager={{ rows: data.triggers.length, filtered, newer, older }}
          search={search}
          pageSize={{ value: search.size ?? DEFAULT_PAGE_SIZE, accountId, onChange: changeSize }}
        />
      ) : null}
    </div>
  );
}

function TriggerListPager({
  pager,
  search,
  pageSize,
}: {
  pager: {
    rows: number;
    filtered: boolean;
    newer: PaginationTarget | null;
    older: PaginationTarget | null;
  };
  search: TriggerSearch;
  pageSize: { value: PageSize; accountId: string; onChange: (size: PageSize) => void };
}) {
  const summary = `${pager.rows} ${pager.rows === 1 ? "trigger" : "triggers"}`;
  const announcement = triggerListAnnouncement(
    search,
    pageSize.value,
    pager.filtered && pager.rows === 0 ? NO_FILTERED_TRIGGERS : summary,
  );
  return (
    <Pagination
      label="Trigger pages"
      position={search.cursor ?? ""}
      fallbackFocusId={LIST_HEADING_ID}
      summary={summary}
      announcement={announcement}
      newer={pager.newer}
      older={pager.older}
      pageSize={pageSize}
      previousLabel="Previous"
      nextLabel="Next"
    />
  );
}
