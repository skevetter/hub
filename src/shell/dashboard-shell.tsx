/* oxlint-disable typescript-eslint/no-unsafe-type-assertion -- dynamic tenant URLs are assembled from server-resolved route metadata */
import { Outlet, useNavigate } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useMemo } from "react";
import { CrumbLabelsProvider } from "../navigation/crumb-label-context.js";
import { Page } from "../components/app/page.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { NavigationPending } from "../components/app/navigation-pending.js";
import { Toaster } from "../components/app/toaster.js";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuItem,
  SidebarProvider,
} from "../components/ui/sidebar.js";
import type { ActiveAccountState } from "../auth/organization-contract.js";
import { createOrganization, selectOrganization, signOut } from "../auth/functions.js";
import { ErrorSummary } from "../auth/account-states.js";
import { ActiveAccountProvider } from "../auth/active-account.js";
import type { Result } from "../contract/respond.js";
import { ACCOUNT_MUTATION_KEY, useAccountMutationError } from "../auth/account-mutation.js";
import { useTenantContextMutationPending } from "../auth/tenant-mutation.js";
import { leaveReader } from "../auth/reader-cache.js";
import {
  RouteTenantProvider,
  useOptionalRouteTenant,
  useRouteTenantStatus,
} from "../projects/context.js";
import { SidebarHelp } from "../auth/sidebar-help.js";
import { ExecutionMeter } from "../entitlements/ui/index.js";
import { NavigationGroup } from "./navigation-group.js";
import { organizationNavigation } from "./sections.js";
import { CONTENT_CLASS, INSET_CLASS, SIDEBAR_STYLE } from "./frame.js";
import { AccountMenu, OrganizationSwitcher, type RouteTenant } from "./switchers.js";
import { CommandMenuProvider, CommandSearchButton } from "./command-menu.js";
import { PhoneHeader, PhoneNavigation } from "./phone-navigation.js";
import { SiteHeader } from "./site-header.js";
import { RoutePending } from "./route-pending.js";
import { ModalInert } from "./modal-inert.js";
import { CONTENT_ID, SkipLink } from "./skip-link.js";
import { SiteHeaderActionsProvider } from "./site-header-actions.js";

type ActiveAccount = ActiveAccountState;
type AccountCommandResult = Result<{
  state: "sessionExpired" | "organizationRequired" | "complete";
}>;
type CreateOrganizationCommandResult = Result<{
  state: "sessionExpired" | "complete";
  organizationSlug?: string;
}>;

export function DashboardShell({ account }: { account: ActiveAccount }) {
  const actions = useDashboardAccountActions();
  return (
    <SidebarProvider style={SIDEBAR_STYLE}>
      <RouteTenantProvider>
        <DashboardContent account={account} {...actions} />
      </RouteTenantProvider>
    </SidebarProvider>
  );
}

function useDashboardAccountActions() {
  const navigate = useNavigate();
  const createOrganizationCommand = useAccountCommand(
    useServerFn(createOrganization) as (
      input: Parameters<typeof createOrganization>[0],
    ) => Promise<CreateOrganizationCommandResult>,
  );
  const signOutCommand = useAccountCommand(
    useServerFn(signOut) as (
      input: Parameters<typeof signOut>[0],
    ) => Promise<Result<Record<string, never>>>,
    { signsOut: true },
  );
  const selectOrganizationCommand = useAccountCommand(
    useServerFn(selectOrganization) as (
      input: Parameters<typeof selectOrganization>[0],
    ) => Promise<AccountCommandResult>,
  );
  const create = useMutation({
    mutationKey: ACCOUNT_MUTATION_KEY,
    mutationFn: createOrganizationCommand,
    onSuccess: openCreatedOrganization,
  });
  const select = useMutation({
    mutationKey: ACCOUNT_MUTATION_KEY,
    mutationFn: ({ input }: { input: Parameters<typeof selectOrganization>[0]; slug: string }) =>
      selectOrganizationCommand(input),
    onSuccess: async (result, variables) => {
      if (result.status === "ok" && result.data.state === "complete") {
        await navigate({
          to: "/o/$organizationSlug/home",
          params: { organizationSlug: variables.slug },
        });
      }
    },
  });
  const leave = useMutation({
    mutationKey: ACCOUNT_MUTATION_KEY,
    mutationFn: signOutCommand,
  });
  const tenantContextMutationsPending = useTenantContextMutationPending();
  const tenantContextTransitioning = create.isPending || select.isPending || leave.isPending;
  const failed = useAccountMutationError();
  const createAccount = useCallback((name: string) => create.mutate({ data: { name } }), [create]);
  const selectAccount = useCallback(
    (organizationId: string, slug: string) =>
      select.mutate({ input: { data: { organizationId } }, slug }),
    [select],
  );
  const leaveAccount = useCallback(() => leave.mutate({}), [leave]);
  return {
    busy: tenantContextMutationsPending,
    transitioning: tenantContextTransitioning,
    error: failed,
    onCreateOrganization: createAccount,
    onSelectOrganization: selectAccount,
    onSignOut: leaveAccount,
  };
}

type DashboardContentProps = { account: ActiveAccount } & ReturnType<
  typeof useDashboardAccountActions
>;

function DashboardContent(props: DashboardContentProps) {
  const { account, error, transitioning } = props;
  const tenant = useOptionalRouteTenant() ?? undefined;
  const unavailable = useRouteTenantStatus().state === "failed";
  const organization = tenant?.organization ?? account.organization;
  const navigation = organizationNavigation(organization.slug, {
    sessionsEnabled: account.features?.interactiveSessions === true,
    manageResources: tenant?.capabilities.manageResources ?? account.capabilities.manageResources,
  });
  const sidebar = <DashboardSidebar {...props} tenant={tenant} navigation={navigation} />;
  const settings = useMemo(
    () => ({
      slug: organization.slug,
      manageResources: tenant?.capabilities.manageResources ?? account.capabilities.manageResources,
      isInstanceOperator: account.isInstanceOperator,
    }),
    [organization.slug, tenant, account],
  );

  return (
    <CrumbLabelsProvider>
      <CommandMenuProvider
        navigation={navigation}
        settings={settings}
        memberships={account.memberships}
        busy={props.busy}
        onSelectOrganization={props.onSelectOrganization}
      >
        <ModalInert />
        <SkipLink />
        <Sidebar collapsible="icon" data-rail-focus>
          <DashboardSidebar {...props} tenant={tenant} navigation={navigation} />
        </Sidebar>
        <SiteHeaderActionsProvider>
          <SidebarInset className={INSET_CLASS}>
            <ShellHeaders
              organization={organization}
              unavailable={unavailable}
              project={tenant?.project?.name}
            />
            {/* The app's one content inset. Screens never pad themselves. */}
            <div id={CONTENT_ID} tabIndex={-1} className={CONTENT_CLASS}>
              <Page>
                <ErrorSummary message={error} />
                <PageContent account={account} tenant={tenant} transitioning={transitioning} />
              </Page>
            </div>
          </SidebarInset>
        </SiteHeaderActionsProvider>
        <PhoneNavigation items={navigation.items.slice(0, 3)}>{sidebar}</PhoneNavigation>
        <Toaster returnFocusId={CONTENT_ID} scope={organization.slug} />
      </CommandMenuProvider>
    </CrumbLabelsProvider>
  );
}

function ShellHeaders({
  organization,
  unavailable,
  project,
}: {
  organization: { name: string; slug: string };
  unavailable: boolean;
  project: string | undefined;
}) {
  return (
    <>
      <PhoneHeader
        scope={organization.name}
        organizationSlug={organization.slug}
        unavailable={unavailable}
      />
      <SiteHeader
        scope={organization.name}
        organizationSlug={organization.slug}
        unavailable={unavailable}
        {...(project === undefined ? {} : { project })}
      />
    </>
  );
}

function openCreatedOrganization(result: CreateOrganizationCommandResult) {
  if (result.status !== "ok" || result.data.state !== "complete") return;
  const { organizationSlug } = result.data;
  if (organizationSlug !== undefined) window.location.assign(`/o/${organizationSlug}/home`);
}

function useAccountCommand<TInput, TResult extends Result<{ state?: string }>>(
  command: (input: TInput) => Promise<TResult>,
  { signsOut = false }: { signsOut?: boolean } = {},
): (input: TInput) => Promise<TResult> {
  const queryClient = useQueryClient();
  return useCallback(
    async (input: TInput) => {
      const result = await command(input);
      if (result.status !== "ok") return result;
      if (signsOut || result.data.state === "sessionExpired") leaveReader(queryClient);
      else await queryClient.invalidateQueries({ queryKey: ["account"] });
      return result;
    },
    [command, queryClient, signsOut],
  );
}

/**
 * The page slot. Switching organization and resolving the tenant behind a URL both replace what
 * is inside it and nothing else — the sidebar and site header stay put, because the app is not
 * going anywhere while a read is in flight.
 */
function PageContent({
  account,
  tenant,
  transitioning,
}: {
  account: ActiveAccount;
  tenant: RouteTenant | undefined;
  transitioning: boolean;
}) {
  const status = useRouteTenantStatus();
  // One name for the slot, whichever read is in flight: switching organization and resolving the
  // tenant behind a URL are the same wait to someone listening to the page.
  if (transitioning || status.state === "pending") {
    return <RoutePending label="Loading account context" />;
  }
  if (status.state === "failed") {
    return <FailureAlert title={status.title} error={status.message} fallback={status.message} />;
  }
  return (
    <ActiveAccountProvider account={account}>
      <div key={tenant?.project?.id ?? "organization"}>
        <Outlet />
      </div>
      <NavigationPending />
    </ActiveAccountProvider>
  );
}

function DashboardSidebar({
  account,
  tenant,
  busy,
  onCreateOrganization,
  onSelectOrganization,
  onSignOut,
  navigation,
}: Pick<
  DashboardContentProps,
  "account" | "busy" | "onCreateOrganization" | "onSelectOrganization" | "onSignOut"
> & {
  tenant: RouteTenant | undefined;
  navigation: ReturnType<typeof organizationNavigation>;
}) {
  const organization = tenant?.organization ?? account.organization;
  return (
    <>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <OrganizationSwitcher
              account={account}
              organization={organization}
              role={tenant?.membership.role ?? account.membership.role}
              busy={busy}
              onCreateOrganization={onCreateOrganization}
              onSelectOrganization={onSelectOrganization}
            />
          </SidebarMenuItem>
          <SidebarMenuItem className="hidden md:list-item">
            <CommandSearchButton />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <NavigationGroup label="Organization" {...navigation} />
      </SidebarContent>
      <AccountFooter
        account={account}
        showMeter={tenant !== undefined}
        busy={busy}
        onSignOut={onSignOut}
      />
    </>
  );
}

function AccountFooter({
  account,
  showMeter,
  busy,
  onSignOut,
}: {
  account: ActiveAccount;
  showMeter: boolean;
  busy: boolean;
  onSignOut: () => void;
}) {
  return (
    <SidebarFooter>
      <SidebarMenu>
        {showMeter ? <ExecutionMeter /> : null}
        <SidebarHelp />
        <SidebarMenuItem>
          <AccountMenu
            email={account.account.email}
            name={account.account.name}
            busy={busy}
            onSignOut={onSignOut}
          />
        </SidebarMenuItem>
      </SidebarMenu>
    </SidebarFooter>
  );
}
