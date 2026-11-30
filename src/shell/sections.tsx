import { Cable, Cpu, History, House, MessagesSquare, Settings, Users, Zap } from "lucide-react";

import type { NavigationItem } from "./navigation-group.js";

export function organizationNavigation(
  slug: string,
  { sessionsEnabled, manageResources }: { sessionsEnabled: boolean; manageResources: boolean },
) {
  const base = `/o/${slug}`;
  const setup =
    sessionsEnabled && manageResources ? SETUP_SECTIONS : SETUP_SECTIONS_WITHOUT_PROFILES;
  return {
    items: destinations(
      base,
      sessionsEnabled ? ORGANIZATION_SECTIONS : ORGANIZATION_SECTIONS_WITHOUT_SESSIONS,
    ),
    setup: destinations(base, setup),
    administration: destinations(base, ORGANIZATION_ADMINISTRATION),
  };
}

export interface SectionDestination {
  section: string;
  label: string;
  icon: NavigationItem["icon"];
  subtree?: boolean;
}

export function destinations(
  base: string,
  sections: readonly SectionDestination[],
): NavigationItem[] {
  return sections.map((entry) => ({
    to: `${base}/${entry.section}`,
    label: entry.label,
    icon: entry.icon,
    ...(entry.subtree === undefined ? {} : { subtree: entry.subtree }),
  }));
}

// Where you are, then work, then administration. Home is the landing and says what to do next;
// Team, API keys, Usage, and Billing are configured once and read occasionally, so they sit
// behind Settings rather than competing with the surfaces an operator opens daily, and Settings
// itself sits under a rule: it is where the organization is changed, not where work is done.
export const ORGANIZATION_SECTIONS: readonly SectionDestination[] = [
  { section: "home", label: "Home", icon: House },
  { section: "activity", label: "Activity", icon: History },
  { section: "sessions", label: "Sessions", icon: MessagesSquare, subtree: true },
  { section: "triggers", label: "Triggers", icon: Zap, subtree: true },
];
export const SETUP_SECTIONS: readonly SectionDestination[] = [
  { section: "daemons", label: "Daemons", icon: Cpu },
  { section: "connections", label: "Connections", icon: Cable },
  { section: "sessions/profiles", label: "Profiles", icon: Users, subtree: true },
];
export const ORGANIZATION_ADMINISTRATION: readonly SectionDestination[] = [
  { section: "settings", label: "Settings", icon: Settings, subtree: true },
];
const ORGANIZATION_SECTIONS_WITHOUT_SESSIONS = ORGANIZATION_SECTIONS.filter(
  ({ section }) => section !== "sessions",
);
// Profiles needs sessions and the right to manage resources; the page refuses everyone else.
const SETUP_SECTIONS_WITHOUT_PROFILES = SETUP_SECTIONS.filter(
  ({ section }) => section !== "sessions/profiles",
);
