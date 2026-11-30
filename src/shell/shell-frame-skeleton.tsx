import { useLocation } from "@tanstack/react-router";
import type { ComponentProps } from "react";
import { CircleQuestionMark, Ellipsis, Search, type LucideIcon } from "lucide-react";

import { AccountReadFailure } from "../auth/account-states.js";
import { Page } from "../components/app/page.js";
import { Skeleton } from "../components/ui/skeleton.js";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarSeparator,
} from "../components/ui/sidebar.js";
import { cn } from "../lib/utils.js";
import {
  useActiveDestination,
  usePageContext,
  usePresentedTenantScope,
  type Crumb as CrumbEntry,
} from "../navigation/index.js";
import { CONTENT_CLASS, INSET_CLASS, SIDEBAR_STYLE } from "./frame.js";
import { NAV_BUTTON_CLASS, PHONE_TAB_CLASS } from "./navigation-group.js";
import { PHONE_NAV_CLASS, PhoneHeaderFrame } from "./phone-navigation.js";
import { RoutePending } from "./route-pending.js";
import {
  destinations,
  ORGANIZATION_ADMINISTRATION,
  ORGANIZATION_SECTIONS,
  SETUP_SECTIONS,
  type SectionDestination,
} from "./sections.js";
import { Crumb, SiteHeaderFrame } from "./site-header.js";

/*
 * Rows that exist only for some organizations (Sessions needs the feature, Profiles needs the
 * feature and the right to manage resources). The account is unknown here, so they are held as
 * placeholders rather than named.
 */
const CONDITIONAL_SECTIONS = new Set(["sessions", "sessions/profiles"]);
const PHONE_TABS = 3;
// The frame has nothing to collapse; the shortcut and the toggle must not change the rail the shell mounts into.
const HOLD_OPEN = () => undefined;

/**
 * Whether the page being loaded is a dashboard page. The frame draws the dashboard before the
 * account says there is one, so it is only honest for a URL that can only be a dashboard page.
 */
export function useFramedRoute(): boolean {
  const dashboard = usePageContext().breadcrumbs.length > 0;
  const search = useLocation({ select: (location) => location.searchStr });
  const params = new URLSearchParams(search);
  return dashboard && !params.has("invitation") && !params.has("auth");
}

/** The first frame of a dashboard page while the account is unknown. */
export function ShellFrameSkeleton() {
  const frame = useFrame();
  return (
    <ShellFrame {...frame}>
      <RoutePending label="Loading workspace" />
    </ShellFrame>
  );
}

/** The same frame once the account read has failed: the page's name stays, and so does the way to try again. */
export function ShellFrameFailed(props: ComponentProps<typeof AccountReadFailure>) {
  const frame = useFrame();
  return (
    <ShellFrame {...frame} loading={false}>
      <AccountReadFailure {...props} />
    </ShellFrame>
  );
}

function useFrame() {
  const { breadcrumbs } = usePageContext();
  const scope = usePresentedTenantScope();
  const base = scope === undefined ? undefined : `/o/${scope.organizationSlug}`;
  const all = [...ORGANIZATION_SECTIONS, ...SETUP_SECTIONS, ...ORGANIZATION_ADMINISTRATION];
  const active = useActiveDestination(base === undefined ? [] : destinations(base, all));
  const activeSection =
    base === undefined || active === undefined ? undefined : active.slice(base.length + 1);
  return { trail: breadcrumbs, activeSection };
}

/**
 * The signed-in shell with nothing in it that the account decides: the organization, the person
 * and the entitlement-dependent rows are placeholders; the rail's fixed destinations, the page's
 * name and the page's own shape are real. It shares every box with the shell it stands in for.
 */
export function ShellFrame({
  trail,
  activeSection,
  loading = true,
  children,
}: {
  trail: readonly CrumbEntry[];
  /** The rail destination the URL is under, as its section path. */
  activeSection: string | undefined;
  /** False once the frame holds an answer rather than a wait. */
  loading?: boolean;
  children: React.ReactNode;
}) {
  return (
    <SidebarProvider style={SIDEBAR_STYLE} open onOpenChange={HOLD_OPEN}>
      <Sidebar collapsible="icon" aria-hidden="true">
        <FrameRail activeSection={activeSection} />
      </Sidebar>
      <SidebarInset
        aria-label={loading ? "Loading Paseo Hub" : "Paseo Hub"}
        aria-busy={loading ? "true" : undefined}
        className={INSET_CLASS}
      >
        <FramePhoneHeader trail={trail} />
        <SiteHeaderFrame aria-hidden="true" inert>
          <DesktopTrail trail={trail} />
        </SiteHeaderFrame>
        <div className={CONTENT_CLASS}>
          <Page>{children}</Page>
        </div>
      </SidebarInset>
      <FramePhoneTabs activeSection={activeSection} />
    </SidebarProvider>
  );
}

function DesktopTrail({ trail }: { trail: readonly CrumbEntry[] }) {
  return (
    <div className="hidden min-w-0 items-center gap-1.5 overflow-hidden text-sm md:flex">
      <Skeleton className="h-4 w-28" />
      {trail.map((entry, index) => (
        <Crumb
          key={`${entry.to}:${entry.label}`}
          context={index < trail.length - 1}
          current={index === trail.length - 1}
        >
          {entry.label}
        </Crumb>
      ))}
    </div>
  );
}

function FramePhoneHeader({ trail }: { trail: readonly CrumbEntry[] }) {
  const current = trail.at(-1);
  return (
    <PhoneHeaderFrame aria-hidden="true">
      <div className="grid min-w-0">
        <span className="flex h-4 min-w-0 items-center gap-2 text-xs text-rail-muted">
          <Skeleton className="h-3 w-24 bg-rail-accent" />
          {trail.slice(0, -1).map((entry) => (
            <span key={`${entry.to}:${entry.label}`} className="flex min-w-0 items-center gap-2">
              <span aria-hidden="true">/</span>
              <span className="truncate">{entry.label}</span>
            </span>
          ))}
        </span>
        <span className="truncate text-sm font-strong">{current?.label}</span>
      </div>
      <span className="ml-auto grid size-11 shrink-0 place-items-center text-rail-foreground">
        <Search className="size-4" aria-hidden="true" />
      </span>
    </PhoneHeaderFrame>
  );
}

function FrameRail({ activeSection }: { activeSection: string | undefined }) {
  return (
    <>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <IdentityRow secondary="w-16" />
          </SidebarMenuItem>
          <SidebarMenuItem className="hidden md:list-item">
            <SidebarMenuButton asChild className="h-9 text-rail-muted">
              <div>
                <Search aria-hidden="true" />
                <span>Search</span>
              </div>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <RailRows sections={ORGANIZATION_SECTIONS} activeSection={activeSection} />
          <SidebarGroupLabel className="text-rail-muted">Setup</SidebarGroupLabel>
          <RailRows sections={SETUP_SECTIONS} activeSection={activeSection} />
          <SidebarSeparator className="my-2" />
          <RailRows sections={ORGANIZATION_ADMINISTRATION} activeSection={activeSection} />
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton asChild>
              <div>
                <CircleQuestionMark aria-hidden="true" />
                <span>Help</span>
              </div>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <IdentityRow secondary="w-32" />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </>
  );
}

/** The organization and account rows: a tile over two lines, none of which is known yet. */
function IdentityRow({ secondary }: { secondary: string }) {
  return (
    <SidebarMenuButton asChild size="lg">
      <div>
        <Skeleton className="size-8 shrink-0 bg-sidebar-accent" />
        <span className="grid flex-1 gap-1.5 group-data-[collapsible=icon]:hidden">
          <Skeleton className="h-3.5 w-24 bg-sidebar-accent" />
          <Skeleton className={cn("h-3 bg-sidebar-accent", secondary)} />
        </span>
      </div>
    </SidebarMenuButton>
  );
}

function RailRows({
  sections,
  activeSection,
}: {
  sections: readonly SectionDestination[];
  activeSection: string | undefined;
}) {
  return (
    <SidebarGroupContent>
      <SidebarMenu>
        {sections.map((section) => (
          <SidebarMenuItem key={section.section}>
            {CONDITIONAL_SECTIONS.has(section.section) ? (
              <PlaceholderRow />
            ) : (
              <SectionRow section={section} active={section.section === activeSection} />
            )}
          </SidebarMenuItem>
        ))}
      </SidebarMenu>
    </SidebarGroupContent>
  );
}

function SectionRow({ section, active }: { section: SectionDestination; active: boolean }) {
  const Icon: LucideIcon = section.icon;
  return (
    <SidebarMenuButton asChild isActive={active} className={NAV_BUTTON_CLASS}>
      <div>
        <Icon aria-hidden="true" />
        <span>{section.label}</span>
      </div>
    </SidebarMenuButton>
  );
}

function PlaceholderRow() {
  return (
    <div className="flex h-9 items-center gap-2 px-2">
      <Skeleton className="size-4 shrink-0 bg-sidebar-accent" />
      <Skeleton className="h-4 w-20 bg-sidebar-accent group-data-[collapsible=icon]:hidden" />
    </div>
  );
}

function FramePhoneTabs({ activeSection }: { activeSection: string | undefined }) {
  const tabs = ORGANIZATION_SECTIONS.slice(0, PHONE_TABS);
  return (
    <nav aria-hidden="true" className={PHONE_NAV_CLASS}>
      {tabs.map((section) =>
        CONDITIONAL_SECTIONS.has(section.section) ? (
          <span key={section.section} className={PHONE_TAB_CLASS}>
            <Skeleton className="size-4 bg-rail-accent" />
            <Skeleton className="h-3 w-10 bg-rail-accent" />
          </span>
        ) : (
          <PhoneTab
            key={section.section}
            section={section}
            active={section.section === activeSection}
          />
        ),
      )}
      <span className={cn(PHONE_TAB_CLASS, "text-rail-muted")}>
        <Ellipsis aria-hidden="true" className="size-4" />
        <span>More</span>
      </span>
    </nav>
  );
}

function PhoneTab({ section, active }: { section: SectionDestination; active: boolean }) {
  const Icon: LucideIcon = section.icon;
  return (
    <span
      className={cn(
        PHONE_TAB_CLASS,
        active ? "bg-live font-strong text-live-foreground" : "text-rail-muted",
      )}
    >
      <Icon aria-hidden="true" className="size-4" />
      <span>{section.label}</span>
    </span>
  );
}
