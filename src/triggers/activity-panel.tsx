import { getRouteApi } from "@tanstack/react-router";
import { useCallback, useMemo, type ChangeEvent, type ReactNode } from "react";
import { useSnapshotQuery } from "../queries/index.js";
import { useServerFn } from "@tanstack/react-start";
import { DataTableSkeleton } from "../components/app/data-table.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import {
  ClearListFilters,
  ListFilters,
  ListFilterSelect,
  type ListFilterOption,
} from "../components/app/list-filters.js";
import { DEFAULT_PAGE_SIZE, type PageSize } from "../components/app/page-size.js";
import { LIST_RESULT_ACTION } from "../components/app/list-result-announcement.js";
import { SegmentedControl } from "../components/app/segmented-control.js";
import { DroppedActivityPanel } from "./dropped-activity-panel.js";
import { PageHeader } from "../components/app/page.js";
import { usePageSizePreference } from "../components/app/use-page-size-preference.js";
import { useRouteTenant } from "../projects/context.js";
import {
  FocusWhenControlsLeave,
  hasListControls,
  Pagination,
  type PaginationTarget,
} from "../components/app/pagination.js";
import {
  ACTIVITY_RANGES,
  ACTIVITY_RANGE_LABELS,
  ACTIVITY_STATUSES,
  activityPageKey,
  activityPageRequest,
  activitySearchSchema,
  activityStatusLabel,
  type ActivitySearch,
} from "./activity-query.js";
import { triggerActivityPage, type TriggerActivityPage } from "./functions.js";
import { ACTIVITY_COLUMNS, TriggerActivityTable } from "./activity-table.js";
import { LIST_PROVIDERS, LIST_PROVIDER_LABELS } from "./list-providers.js";

const route = getRouteApi("/_shell/o/$organizationSlug/activity/");
const HEADING_ID = "activity-title";
const FILTERS_ID = "activity-filters";
const LIVE_REFRESH_MS = 5_000;
const ACTIVITY_VIEWS = [
  { value: "runs", label: "Runs" },
  { value: "dropped", label: "Dropped" },
] as const;
const NO_FILTERED_RUNS = "No runs match these filters";
const STATUS_OPTIONS = ACTIVITY_STATUSES.map((value) => ({
  value,
  label: activityStatusLabel(value),
}));
const RANGE_OPTIONS = ACTIVITY_RANGES.map((value) => ({
  value,
  label: ACTIVITY_RANGE_LABELS[value],
}));
const PROVIDER_OPTIONS = LIST_PROVIDERS.map((value) => ({
  value,
  label: LIST_PROVIDER_LABELS[value],
}));

export function TriggerActivityPanel() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const dropped = search.view === "dropped";
  const changeView = useCallback(
    (view: string) => {
      const next = view === "dropped" ? "dropped" : undefined;
      if (search.view === next) return;
      void navigate({
        search: ({ size }) => ({ view: next, size }),
        state: LIST_RESULT_ACTION,
      });
    },
    [navigate, search.view],
  );
  return (
    <>
      <PageHeader id={HEADING_ID} title="Activity" />
      <div className="mb-3">
        <SegmentedControl
          label="Activity view"
          options={ACTIVITY_VIEWS}
          value={dropped ? "dropped" : "runs"}
          onChange={changeView}
        />
      </div>
      {dropped ? <DroppedActivityPanel headingId={HEADING_ID} /> : <RunsActivityPanel />}
    </>
  );
}

function RunsActivityPanel() {
  const tenant = useRouteTenant();
  const load = useServerFn(triggerActivityPage);
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const { cursor, size } = search;
  const organizationSlug = tenant.organization.slug;
  const accountId = tenant.account.id;
  const controls = useRunsActivityControls(size, accountId, navigate);
  const snapshot = useSnapshotQuery({
    queryKey: activityPageKey(organizationSlug, search),
    queryFn: () => load({ data: activityPageRequest(organizationSlug, search) }),
    // Only the newest page is live. An older page does not move, and a hidden tab is not polled.
    ...(cursor === undefined ? { refetchInterval: LIVE_REFRESH_MS } : {}),
  });
  const filters = useRunsActivityFilters(snapshot, search, organizationSlug);
  if (snapshot.status === "pending") {
    return <DataTableSkeleton label="Trigger activity" columns={ACTIVITY_COLUMNS} />;
  }
  if (snapshot.status === "error") {
    return (
      <FailureAlert
        title="Activity unavailable"
        error={snapshot.error}
        fallback="Hub couldn't load trigger activity."
        onRetry={snapshot.refetch}
        page
      />
    );
  }
  return renderRunsActivity({ snapshot, search, organizationSlug, controls, filters });
}

function useRunsActivityControls(
  size: ActivitySearch["size"],
  accountId: string,
  navigate: ReturnType<typeof route.useNavigate>,
) {
  const changeSize = useCallback(
    (next: PageSize, replace = false) => {
      void navigate({
        search: (previous) => ({ ...previous, size: next, cursor: undefined }),
        state: replace ? {} : LIST_RESULT_ACTION,
        replace,
      });
    },
    [navigate],
  );
  usePageSizePreference(size, accountId, changeSize);
  const sizeControl = useMemo(
    () => ({ value: size ?? DEFAULT_PAGE_SIZE, accountId, onChange: changeSize }),
    [accountId, changeSize, size],
  );
  const changeFilter = useCallback(
    ({ currentTarget: { name, value } }: ChangeEvent<HTMLSelectElement>) => {
      void navigate({
        state: LIST_RESULT_ACTION,
        search: (previous) =>
          activitySearchSchema.parse({
            ...previous,
            [name]: value || undefined,
            cursor: undefined,
          }),
      });
    },
    [navigate],
  );
  return { sizeControl, changeFilter };
}

type ActivitySnapshot = ReturnType<typeof useSnapshotQuery<TriggerActivityPage>>;

function useRunsActivityFilters(
  snapshot: ActivitySnapshot,
  search: ActivitySearch,
  organizationSlug: string,
) {
  const { size } = search;
  const triggers = snapshot.data?.triggers;
  const triggerOptions = useMemo(
    () => triggers?.map(({ id, name }) => ({ value: id, label: name })) ?? [],
    [triggers],
  );
  const filtered =
    search.status !== undefined ||
    search.provider !== undefined ||
    search.range !== undefined ||
    search.trigger !== undefined;
  const clear = useMemo(() => {
    const target = pageTarget(organizationSlug, { size }, undefined);
    return <ClearListFilters target={target} focusId={FILTERS_ID} />;
  }, [organizationSlug, size]);
  const empty = useMemo(
    () => (filtered ? { title: NO_FILTERED_RUNS, action: clear } : undefined),
    [clear, filtered],
  );
  return { triggerOptions, filtered, clear, empty };
}

function renderRunsActivity({
  snapshot,
  search,
  organizationSlug,
  controls,
  filters,
}: {
  snapshot: Extract<ActivitySnapshot, { status: "success" }>;
  search: ActivitySearch;
  organizationSlug: string;
  controls: ReturnType<typeof useRunsActivityControls>;
  filters: ReturnType<typeof useRunsActivityFilters>;
}) {
  const { cursor } = search;
  const { sizeControl, changeFilter } = controls;
  const { triggerOptions, filtered, clear, empty } = filters;
  const { activity, nextCursor, previousCursor, startOffset } = snapshot.data;
  const newer =
    previousCursor === null ? null : pageTarget(organizationSlug, search, previousCursor);
  const older = nextCursor === null ? null : pageTarget(organizationSlug, search, nextCursor);
  const controlled = hasListControls({ rows: activity.length, filtered, newer, older });
  const { summary, announcement } = activityPageFeedback({
    search,
    runCount: activity.length,
    startOffset,
    filtered,
    triggerOptions,
  });
  return (
    <>
      {snapshot.refreshFailure === null ? null : (
        <FailureAlert
          title="Activity may be out of date"
          error={snapshot.refreshFailure.message}
          fallback="Hub couldn't refresh trigger activity."
          onRetry={snapshot.refetch}
          page
        />
      )}
      <FocusWhenControlsLeave controls={controlled} fallbackFocusId={HEADING_ID} />
      {controlled
        ? renderActivityFilters(
            search,
            changeFilter,
            triggerOptions,
            filtered && activity.length > 0 ? clear : null,
          )
        : null}
      <TriggerActivityTable activity={activity} organizationSlug={organizationSlug} empty={empty} />
      {controlled
        ? renderActivityPager({ cursor, summary, announcement, newer, older, sizeControl })
        : null}
    </>
  );
}

function renderActivityPager({
  cursor,
  summary,
  announcement,
  newer,
  older,
  sizeControl,
}: {
  cursor: string | undefined;
  summary: string;
  announcement: string;
  newer: PaginationTarget | null;
  older: PaginationTarget | null;
  sizeControl: ReturnType<typeof useRunsActivityControls>["sizeControl"];
}) {
  return (
    <Pagination
      label="Activity pages"
      position={cursor ?? ""}
      fallbackFocusId={HEADING_ID}
      summary={summary}
      announcement={announcement}
      newer={newer}
      older={older}
      pageSize={sizeControl}
    />
  );
}

function renderActivityFilters(
  search: ActivitySearch,
  changeFilter: ReturnType<typeof useRunsActivityControls>["changeFilter"],
  triggerOptions: readonly ListFilterOption[],
  clear: ReactNode,
) {
  return (
    <ListFilters id={FILTERS_ID}>
      <ListFilterSelect
        name="status"
        label="Status"
        allLabel="All statuses"
        options={STATUS_OPTIONS}
        value={search.status}
        onChange={changeFilter}
      />
      <ListFilterSelect
        name="trigger"
        label="Trigger"
        allLabel="All triggers"
        options={triggerOptions}
        value={search.trigger}
        onChange={changeFilter}
      />
      <ListFilterSelect
        name="provider"
        label="Provider"
        allLabel="All providers"
        options={PROVIDER_OPTIONS}
        value={search.provider}
        onChange={changeFilter}
      />
      <ListFilterSelect
        name="range"
        label="Time range"
        allLabel="All time"
        options={RANGE_OPTIONS}
        value={search.range}
        onChange={changeFilter}
      />
      {clear}
    </ListFilters>
  );
}

function activityPageFeedback({
  search,
  runCount,
  startOffset,
  filtered,
  triggerOptions,
}: {
  search: ActivitySearch;
  runCount: number;
  startOffset: number | null;
  filtered: boolean;
  triggerOptions: readonly ListFilterOption[];
}) {
  const { size } = search;
  const count = `${runCount} ${runCount === 1 ? "run" : "runs"}`;
  const rows =
    runCount === 0 || startOffset === null
      ? undefined
      : `${startOffset + 1} to ${startOffset + runCount}`;
  const announcement = [
    filtered && runCount === 0 ? NO_FILTERED_RUNS : count,
    rows === undefined ? undefined : `Rows ${rows}`,
    `Rows per page ${size ?? DEFAULT_PAGE_SIZE}`,
    ...activityFilterDetails(search, triggerOptions),
  ]
    .filter((detail) => detail !== undefined)
    .join(". ");
  return { summary: rows ?? count, announcement };
}

function activityFilterDetails(
  { status, provider, trigger, range }: ActivitySearch,
  triggerOptions: readonly ListFilterOption[],
) {
  return [
    status === undefined ? undefined : `Status ${activityStatusLabel(status)}`,
    provider === undefined ? undefined : `Provider ${LIST_PROVIDER_LABELS[provider]}`,
    trigger === undefined
      ? undefined
      : `Trigger ${triggerOptions.find(({ value }) => value === trigger)?.label ?? "unavailable"}`,
    range === undefined ? undefined : ACTIVITY_RANGE_LABELS[range],
  ];
}

/** Newer follows the server's reverse cursor, so rows inserted since are not skipped. */
function pageTarget(
  organizationSlug: string,
  search: ActivitySearch,
  cursor: string | undefined,
): PaginationTarget {
  return {
    to: "/o/$organizationSlug/activity",
    params: { organizationSlug },
    search: { ...search, cursor },
  };
}
