import { useSnapshotQuery } from "../queries/index.js";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type SyntheticEvent,
} from "react";
import { useActiveAccount } from "../auth/active-account.js";
import { ConfirmMenuItem } from "../components/app/confirm-action.js";
import { DeviceCardSkeleton } from "../components/app/device-card.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { FormDialog } from "../components/app/form-dialog.js";
import { FormField } from "../components/app/form-field.js";
import { ListFilters } from "../components/app/list-filters.js";
import { PageHeader } from "../components/app/page.js";
import { RowActions } from "../components/app/row-actions.js";
import { SegmentedControl } from "../components/app/segmented-control.js";
import { DropdownMenuItem } from "../components/ui/dropdown-menu.js";
import {
  daemonList,
  renameDaemon,
  revokeDaemon,
  setDaemonMaxAgents,
  type BrowserDaemon,
  type BrowserDaemonList,
  type DaemonCommand,
} from "./functions.js";
import type { Result } from "../contract/respond.js";
import { DAEMON_MUTATION_KEY } from "../auth/tenant-mutation.js";
import { ConnectAnotherDaemon, DaemonDevice, DaemonFigures, DaemonResults } from "./daemon-list.js";
import {
  deviceStatus,
  filterDaemons,
  type DaemonFilterStatus,
  type DeviceProfileName,
} from "./device-details.js";
import { useDeviceProfiles, useDeviceProviders } from "./device-queries.js";
import { createProviderReadLimiter, type ProviderReadLimiter } from "./provider-read-limiter.js";
import { daemonsQueryKey, refreshDaemons } from "./status.js";

const FILTER_OPTIONS = [
  { value: "all", label: "All" },
  { value: "connected", label: "Connected" },
  { value: "offline", label: "Offline" },
];
const DISABLED_FILTER_OPTIONS = FILTER_OPTIONS.map((option) => ({ ...option, disabled: true }));
const INITIAL_FILTERS = { search: "", status: "all" } as const;
const EMPTY_PROFILE_NAMES: readonly DeviceProfileName[] = [];

interface CompletedDaemonAction {
  accountId: string;
  organizationSlug: string;
  daemonId: string;
}

interface DaemonsScope {
  accountId: string;
  organizationId: string;
  organizationSlug: string;
}

export function DaemonsPanel({
  accountId: tenantAccountId,
  organizationId,
  organizationSlug,
}: DaemonsScope) {
  const { account, features } = useActiveAccount();
  const showProfiles = features?.interactiveSessions === true;
  return (
    <>
      <PageHeader id="daemons-heading" title="Daemons" />
      {tenantAccountId === account.id ? (
        <AccountDaemons
          key={`${account.id}:${organizationId}`}
          accountId={account.id}
          organizationId={organizationId}
          organizationSlug={organizationSlug}
          showProfiles={showProfiles}
        />
      ) : (
        <DaemonsLoading showProfiles={showProfiles} />
      )}
    </>
  );
}

function AccountDaemons({
  accountId,
  organizationId,
  organizationSlug,
  showProfiles,
}: DaemonsScope & { showProfiles: boolean }) {
  const queryClient = useQueryClient();
  const queryKey = daemonsQueryKey(accountId, organizationId);
  const loadDaemons = useServerFn(daemonList);
  const snapshot = useSnapshotQuery({
    queryKey,
    queryFn: () => loadDaemons({ data: { organizationSlug } }),
  });
  const scope = { accountId, organizationId, organizationSlug };
  const commands = useDaemonCommands(scope, queryClient);
  return renderDaemonsSnapshot({ ...scope, showProfiles }, snapshot, commands);
}

function useDaemonRefresh(
  accountId: string,
  organizationId: string,
  queryClient: ReturnType<typeof useQueryClient>,
) {
  const [completedAction, setCompletedAction] = useState<CompletedDaemonAction>();
  const refreshAfterAction = useCallback(
    async (
      result: Result<DaemonCommand>,
      {
        data,
      }: {
        data: {
          organizationSlug: string;
          daemonId: string;
        };
      },
    ) => {
      if (result.status !== "ok") return;
      if (result.data.state === "complete") {
        await refreshDaemons(queryClient, accountId, organizationId);
        setCompletedAction({
          accountId,
          organizationSlug: data.organizationSlug,
          daemonId: data.daemonId,
        });
        return;
      }
      queryClient.removeQueries({ queryKey: daemonsQueryKey(accountId, organizationId) });
      await queryClient.invalidateQueries({ queryKey: ["account"] });
    },
    [accountId, organizationId, queryClient],
  );
  return { completedAction, refreshAfterAction };
}

function useDaemonLimit(
  organizationSlug: string,
  refreshAfterAction: ReturnType<typeof useDaemonRefresh>["refreshAfterAction"],
) {
  const limitCommand = useServerFn(setDaemonMaxAgents);
  const limit = useMutation({
    mutationKey: DAEMON_MUTATION_KEY,
    mutationFn: limitCommand,
    onSuccess: refreshAfterAction,
  });
  const limitSelected = useCallback(
    async (daemonId: string, maxAgents: number | null) => {
      try {
        const result = await limit.mutateAsync({
          data: { organizationSlug, daemonId, maxAgents },
        });
        if (result.status === "error") return result.error.message;
        return result.data.state === "complete"
          ? undefined
          : "The daemon is no longer available in the current organization. Reload the daemon list.";
      } catch {
        return "Hub did not receive the result. Check your connection and reload the daemon list.";
      }
    },
    [organizationSlug, limit],
  );
  return { limit, limitSelected };
}

function useDaemonCommands(
  { accountId, organizationId, organizationSlug }: DaemonsScope,
  queryClient: ReturnType<typeof useQueryClient>,
) {
  const { completedAction, refreshAfterAction } = useDaemonRefresh(
    accountId,
    organizationId,
    queryClient,
  );
  const renameDaemonCommand = useServerFn(renameDaemon);
  const rename = useMutation({
    mutationKey: DAEMON_MUTATION_KEY,
    mutationFn: renameDaemonCommand,
    onSuccess: refreshAfterAction,
  });
  const revokeDaemonCommand = useServerFn(revokeDaemon);
  const revoke = useMutation({
    mutationKey: DAEMON_MUTATION_KEY,
    mutationFn: revokeDaemonCommand,
    onSuccess: refreshAfterAction,
  });
  const { limit, limitSelected } = useDaemonLimit(organizationSlug, refreshAfterAction);
  const renameSelected = useCallback(
    async (daemonId: string, slug: string) => {
      try {
        const result = await rename.mutateAsync({
          data: { organizationSlug, daemonId, slug },
        });
        if (result.status === "error") return result.error.message;
        return result.data.state === "complete"
          ? undefined
          : "The daemon is no longer available in the current organization. Reload the daemon list.";
      } catch {
        return "Hub did not receive the daemon rename result. Check your connection and reload its current name.";
      }
    },
    [organizationSlug, rename],
  );
  const revokeSelected = useCallback(
    (daemonId: string) => revoke.mutate({ data: { organizationSlug, daemonId } }),
    [organizationSlug, revoke],
  );
  const busy = rename.isPending || revoke.isPending || limit.isPending;
  return { completedAction, busy, revoke, renameSelected, revokeSelected, limitSelected };
}

function renderDaemonsSnapshot(
  { accountId, organizationSlug, showProfiles }: DaemonsScope & { showProfiles: boolean },
  snapshot: ReturnType<typeof useSnapshotQuery<BrowserDaemonList>>,
  commands: ReturnType<typeof useDaemonCommands>,
) {
  const { completedAction, busy, revoke, renameSelected, revokeSelected, limitSelected } = commands;
  const revokeFailed = revoke.isError || revoke.data?.status === "error";
  return (
    <>
      {revokeFailed ? (
        <FailureAlert
          page
          title="The daemon wasn't revoked"
          error={revoke.data}
          fallback="Hub did not receive the daemon revocation result. Check your connection and reload its current status."
        />
      ) : null}
      {snapshot.status === "pending" ? <DaemonsLoading showProfiles={showProfiles} /> : null}
      {snapshot.status === "error" ? (
        <FailureAlert
          title="Daemons unavailable"
          error={snapshot.error}
          fallback="Hub did not receive the daemon list. Check your connection and try again."
          onRetry={snapshot.refetch}
        />
      ) : null}
      {snapshot.status === "success" ? (
        <DaemonsContent
          snapshot={snapshot.data}
          accountId={accountId}
          organizationSlug={organizationSlug}
          showProfiles={showProfiles}
          completedAction={
            completedAction?.accountId === accountId &&
            completedAction.organizationSlug === organizationSlug
              ? completedAction
              : undefined
          }
          busy={busy}
          onRename={renameSelected}
          onRevoke={revokeSelected}
          onLimit={limitSelected}
        />
      ) : null}
    </>
  );
}

interface DaemonActions {
  busy: boolean;
  onRename: (daemonId: string, slug: string) => Promise<string | undefined>;
  onRevoke: (daemonId: string) => void;
  onLimit: (daemonId: string, maxAgents: number | null) => Promise<string | undefined>;
}

interface DaemonsFilters {
  search: string;
  status: DaemonFilterStatus;
}

interface DaemonsContentProps extends DaemonActions {
  snapshot: BrowserDaemonList;
  accountId: string;
  organizationSlug: string;
  showProfiles: boolean;
  completedAction: CompletedDaemonAction | undefined;
}

function useDaemonsContent({
  snapshot,
  accountId,
  organizationSlug,
  showProfiles,
  completedAction,
  busy,
}: DaemonsContentProps) {
  const searchId = useId();
  const [providerReads] = useState(createProviderReadLimiter);
  const [filters, setFilters] = useState<DaemonsFilters>(INITIAL_FILTERS);
  const [hasFiltered, setHasFiltered] = useState(false);
  const { daemons, canManage } = snapshot;
  const matches = filterDaemons(daemons, filters.search, filters.status);
  useLayoutEffect(() => {
    providerReads.reconcile(
      matches.filter((daemon) => deviceStatus(daemon) === "connected").map(({ id }) => id),
    );
  }, [matches, providerReads]);
  const profiles = useDeviceProfiles(
    showProfiles && canManage && daemons.length > 0,
    accountId,
    organizationSlug,
  );
  useRestoreDaemonActionFocus(searchId, busy, completedAction);
  const apply = useCallback((next: DaemonsFilters) => {
    setFilters(next);
    setHasFiltered(true);
  }, []);
  const search = useCallback(
    (value: string) => apply({ ...filters, search: value }),
    [apply, filters],
  );
  const changeStatus = useCallback(
    (value: string) => {
      if (value === "all" || value === "connected" || value === "offline") {
        apply({ ...filters, status: value });
      }
    },
    [apply, filters],
  );
  const clear = useCallback(() => {
    document.getElementById(searchId)?.focus();
    apply(INITIAL_FILTERS);
  }, [apply, searchId]);

  return {
    searchId,
    filters,
    hasFiltered,
    matches,
    profiles,
    providerReads,
    search,
    changeStatus,
    clear,
  };
}

function useRestoreDaemonActionFocus(
  searchId: string,
  busy: boolean,
  completedAction: CompletedDaemonAction | undefined,
) {
  const lastRestored = useRef<CompletedDaemonAction>(undefined);
  useEffect(() => {
    if (completedAction === undefined || busy || completedAction === lastRestored.current)
      return undefined;
    // Let the dialog finish its own close and focus restoration before moving focus.
    const restore = window.setTimeout(() => {
      focusDaemonActions(searchId, completedAction.daemonId);
      lastRestored.current = completedAction;
    });
    return () => window.clearTimeout(restore);
  }, [busy, completedAction, searchId]);
}

function DaemonsContent(props: DaemonsContentProps) {
  const { snapshot, completedAction, accountId, organizationSlug, busy, ...actions } = props;
  const { onRename, onRevoke, onLimit } = actions;
  const { daemons, canManage } = snapshot;
  const {
    searchId,
    filters,
    hasFiltered,
    matches,
    profiles,
    providerReads,
    search,
    changeStatus,
    clear,
  } = useDaemonsContent(props);
  const device = {
    searchId,
    accountId,
    organizationSlug,
    profiles,
    providerReads,
    canManage,
    busy,
    onRename,
    onRevoke,
    onLimit,
  };
  return (
    <>
      <DaemonFigures daemons={daemons} />
      {daemons.length === 0 ? null : (
        <DaemonFilters
          searchId={searchId}
          filters={filters}
          onSearch={search}
          onStatusChange={changeStatus}
        />
      )}
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {hasFiltered || completedAction !== undefined
          ? `${matches.length} ${matches.length === 1 ? "daemon" : "daemons"} shown`
          : null}
      </span>
      {renderDaemonResults(matches, daemons.length > 0, clear, device)}
    </>
  );
}

function renderDaemonResults(
  matches: readonly BrowserDaemon[],
  hasDaemons: boolean,
  clear: () => void,
  device: Omit<Parameters<typeof ConnectedDaemonDevice>[0], "daemon">,
) {
  return (
    <div className="grid min-w-0 gap-6">
      <DaemonResults hasDaemons={hasDaemons} onClear={clear}>
        {matches.map((daemon) => (
          <ConnectedDaemonDevice key={daemon.id} daemon={daemon} {...device} />
        ))}
      </DaemonResults>
      {hasDaemons && device.canManage ? <ConnectAnotherDaemon /> : null}
    </div>
  );
}

function DaemonFilters({
  filters,
  searchId,
  onSearch,
  onStatusChange = ignoreFilter,
}: {
  filters: DaemonsFilters;
  searchId: string;
  onSearch?: (value: string) => void;
  onStatusChange?: (value: string) => void;
}) {
  const disabled = onSearch === undefined;
  return (
    <ListFilters id={`${searchId}-filters`}>
      <div className="min-w-0 flex-1 basis-48 sm:max-w-xs">
        <FormField
          id={searchId}
          label="Search daemons"
          name="daemon-search"
          kind="text"
          value={filters.search}
          disabled={disabled}
          {...(onSearch === undefined ? {} : { onChange: onSearch })}
        />
      </div>
      <SegmentedControl
        label="Daemon status"
        description="Daemon status"
        value={filters.status}
        options={disabled ? DISABLED_FILTER_OPTIONS : FILTER_OPTIONS}
        onChange={onStatusChange}
      />
    </ListFilters>
  );
}

function ignoreFilter() {}

function DaemonsLoading({ showProfiles }: { showProfiles: boolean }) {
  const searchId = useId();
  return (
    <div aria-busy="true" aria-label="Loading daemons">
      <DaemonFilters filters={INITIAL_FILTERS} searchId={searchId} />
      <div className="grid gap-3">
        <DeviceCardSkeleton detailCount={showProfiles ? 3 : 2} />
        <DeviceCardSkeleton detailCount={showProfiles ? 3 : 2} />
      </div>
    </div>
  );
}

function ConnectedDaemonDevice({
  daemon,
  searchId,
  accountId,
  organizationSlug,
  profiles,
  providerReads,
  canManage,
  busy,
  onRename,
  onRevoke,
  onLimit,
}: DaemonActions & {
  daemon: BrowserDaemon;
  searchId: string;
  accountId: string;
  organizationSlug: string;
  profiles: ReturnType<typeof useDeviceProfiles>;
  providerReads: ProviderReadLimiter;
  canManage: boolean;
}) {
  const providers = useDeviceProviders(daemon, accountId, organizationSlug, providerReads);
  const deviceProfiles = useMemo(
    () =>
      profiles === undefined
        ? undefined
        : {
            names: profiles.byDaemon?.get(daemon.id) ?? EMPTY_PROFILE_NAMES,
            message: profiles.message,
          },
    [daemon.id, profiles],
  );
  const actions = useMemo(
    () =>
      canManage ? (
        <DaemonRowActions
          daemon={daemon}
          searchId={searchId}
          busy={busy}
          onRename={onRename}
          onRevoke={onRevoke}
          onLimit={onLimit}
        />
      ) : null,
    [busy, canManage, daemon, onLimit, onRename, onRevoke, searchId],
  );
  return (
    <DaemonDevice
      daemon={daemon}
      organizationSlug={organizationSlug}
      providers={providers}
      profiles={deviceProfiles}
      actions={actions}
    />
  );
}

function daemonActionsId(searchId: string, daemonId: string) {
  return `${searchId}-actions-${daemonId}`;
}

function focusDaemonActions(searchId: string, daemonId: string) {
  const trigger = document
    .getElementById(daemonActionsId(searchId, daemonId))
    ?.querySelector("button");
  (trigger ?? document.getElementById(searchId))?.focus();
}

function DaemonRowActions({
  daemon,
  searchId,
  busy,
  onRename,
  onRevoke,
  onLimit,
}: DaemonActions & { daemon: BrowserDaemon; searchId: string }) {
  const [limiting, setLimiting] = useState(false);
  const requestLimit = useCallback(() => setLimiting(true), []);
  const [renaming, setRenaming] = useState(false);
  const requestRename = useCallback(() => setRenaming(true), []);
  const revoke = useCallback(() => onRevoke(daemon.id), [daemon.id, onRevoke]);

  return (
    <>
      <div id={daemonActionsId(searchId, daemon.id)}>
        <RowActions label={`Actions for ${daemon.slug}`}>
          <DropdownMenuItem disabled={busy} onSelect={requestRename}>
            Rename
          </DropdownMenuItem>
          {daemon.status === "revoked" ? null : (
            <DropdownMenuItem disabled={busy} onSelect={requestLimit}>
              Agents at once
            </DropdownMenuItem>
          )}
          {daemon.status === "revoked" ? null : (
            <ConfirmMenuItem
              busy={busy}
              destructive
              label="Revoke"
              title={`Revoke ${daemon.slug}?`}
              description="The daemon will disconnect and its credential cannot reconnect."
              cancelLabel="Cancel"
              confirmLabel="Revoke daemon"
              onConfirm={revoke}
            />
          )}
        </RowActions>
      </div>
      <RenameDaemonDialog
        daemon={daemon}
        searchId={searchId}
        busy={busy}
        onRename={onRename}
        open={renaming}
        onOpenChange={setRenaming}
      />
      <DaemonLimitDialog
        daemon={daemon}
        searchId={searchId}
        busy={busy}
        onLimit={onLimit}
        open={limiting}
        onOpenChange={setLimiting}
      />
    </>
  );
}

interface RenameDaemonDialogProps {
  daemon: BrowserDaemon;
  searchId: string;
  busy: boolean;
  onRename: (daemonId: string, slug: string) => Promise<string | undefined>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function useDaemonRename({
  daemon,
  searchId,
  onRename,
  open,
  onOpenChange,
}: RenameDaemonDialogProps) {
  const [error, setError] = useState<string>();
  const renamed = useRef(false);
  useEffect(() => {
    if (!open) return undefined;
    renamed.current = false;
    return () => {
      if (!renamed.current) {
        window.setTimeout(() => focusDaemonActions(searchId, daemon.id));
      }
    };
  }, [daemon.id, open, searchId]);
  const changeOpen = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) setError(undefined);
      onOpenChange(nextOpen);
    },
    [onOpenChange],
  );
  const completeRename = useCallback(
    async (slug: string) => {
      const failure = await onRename(daemon.id, slug);
      setError(failure);
      if (failure === undefined) {
        renamed.current = true;
        changeOpen(false);
      }
    },
    [changeOpen, daemon.id, onRename],
  );
  const submit = useCallback(
    (event: SyntheticEvent<HTMLFormElement>) => {
      event.preventDefault();
      const slug = new FormData(event.currentTarget).get("slug");
      if (typeof slug !== "string") return;
      void completeRename(slug);
    },
    [completeRename],
  );

  return { error, changeOpen, submit };
}

function RenameDaemonDialog(props: RenameDaemonDialogProps) {
  const { daemon, open, busy } = props;
  const { error, changeOpen, submit } = useDaemonRename(props);
  return (
    <FormDialog
      open={open}
      onOpenChange={changeOpen}
      title="Rename daemon"
      label={`Rename ${daemon.slug}`}
      submitLabel="Rename"
      busy={busy}
      onSubmit={submit}
    >
      <FormField
        id={`daemon-slug-${daemon.id}`}
        label="Daemon slug"
        kind="text"
        name="slug"
        defaultValue={daemon.slug}
        maxLength={100}
        required
        {...(error === undefined ? {} : { error })}
      />
    </FormDialog>
  );
}

interface DaemonLimitFormOptions {
  daemon: BrowserDaemon;
  searchId: string;
  onLimit: DaemonActions["onLimit"];
  onOpenChange: (open: boolean) => void;
}

function useDaemonLimitForm({ daemon, searchId, onLimit, onOpenChange }: DaemonLimitFormOptions) {
  const [error, setError] = useState<string>();
  const changeOpen = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        setError(undefined);
        window.setTimeout(() => focusDaemonActions(searchId, daemon.id));
      }
      onOpenChange(nextOpen);
    },
    [daemon.id, onOpenChange, searchId],
  );
  const submit = useCallback(
    (event: SyntheticEvent<HTMLFormElement>) => {
      event.preventDefault();
      const entered = new FormData(event.currentTarget).get("maxAgents");
      if (typeof entered !== "string") return;
      const maxAgents = entered.trim() === "" ? null : Number(entered);
      if (
        maxAgents !== null &&
        !(Number.isInteger(maxAgents) && maxAgents >= 1 && maxAgents <= 50)
      ) {
        setError("Enter a whole number from 1 to 50, or leave it empty for no limit.");
        return;
      }
      void onLimit(daemon.id, maxAgents).then((failure) => {
        setError(failure);
        if (failure === undefined) changeOpen(false);
        return undefined;
      });
    },
    [changeOpen, daemon.id, onLimit],
  );
  return { error, changeOpen, submit };
}

function DaemonLimitDialog({
  daemon,
  searchId,
  busy,
  onLimit,
  open,
  onOpenChange,
}: {
  daemon: BrowserDaemon;
  searchId: string;
  busy: boolean;
  onLimit: DaemonActions["onLimit"];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { error, changeOpen, submit } = useDaemonLimitForm({
    daemon,
    searchId,
    onLimit,
    onOpenChange,
  });
  return (
    <FormDialog
      open={open}
      onOpenChange={changeOpen}
      title="Agents at once"
      label={`Agents at once on ${daemon.slug}`}
      submitLabel="Save"
      busy={busy}
      onSubmit={submit}
    >
      <FormField
        id={`daemon-max-agents-${daemon.id}`}
        label="Agents at once"
        description="Workflow steps wait while this many of their agents are running here. Leave empty for no limit."
        kind="number"
        name="maxAgents"
        min={1}
        step={1}
        defaultValue={daemon.maxAgents === null ? "" : String(daemon.maxAgents)}
        {...(error === undefined ? {} : { error })}
      />
    </FormDialog>
  );
}
