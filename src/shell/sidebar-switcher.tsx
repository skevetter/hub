import { ChevronsUpDown } from "lucide-react";
import type { ReactNode, RefObject } from "react";

import { cn } from "../lib/utils.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { SidebarMenuButton } from "../components/ui/sidebar.js";

/**
 * The sidebar header row: a mark, where you are, and — when there is somewhere else to be — the
 * menu that takes you there. Organization, project, account, and instance are four levels of
 * the same question, so they are four uses of one row rather than four hand-styled ones that
 * drift a pixel apart every time somebody edits the sidebar.
 *
 * `lg` puts the mark in a square tile over two lines of label; `default` is one line with a
 * plain glyph, for a level that sits underneath another one already saying where you are.
 */
export interface SwitcherFace {
  /** A glyph or a pair of initials. The tile around it belongs to the row, not to the caller. */
  media: ReactNode;
  primary: string;
  secondary?: string;
  size?: "default" | "lg";
  /** `accent` is for the account, which is a person rather than a tenant. */
  tone?: "primary" | "accent";
}

export function SidebarSwitcher({
  level,
  media,
  primary,
  secondary,
  size = "lg",
  tone = "primary",
  side = "bottom",
  trigger,
  children,
}: SwitcherFace & {
  /**
   * Names the level being switched, e.g. "Organization". It is read after the visible text rather
   * than replacing it, so the accessible name still contains what is on screen.
   */
  level?: string;
  side?: "top" | "bottom";
  trigger?: RefObject<HTMLButtonElement | null>;
  /** The menu items. The menu itself, its width, and its offset belong to the row. */
  children: ReactNode;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <SidebarMenuButton
          {...(trigger === undefined ? {} : { ref: trigger })}
          size={size}
          tooltip={primary}
          className="data-[state=open]:bg-sidebar-accent"
        >
          <Face
            media={media}
            primary={primary}
            size={size}
            tone={tone}
            {...(secondary === undefined ? {} : { secondary })}
          />
          {level === undefined ? null : <span className="sr-only">{level}</span>}
          <ChevronsUpDown aria-hidden="true" className="ml-auto size-4 text-rail-muted" />
        </SidebarMenuButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side={side}
        sideOffset={4}
        className="w-(--radix-dropdown-menu-trigger-width) min-w-56"
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Face({
  media,
  primary,
  secondary,
  size,
  tone,
}: Required<Pick<SwitcherFace, "media" | "size" | "tone">> & {
  primary: string;
  secondary?: string;
}) {
  return (
    <>
      {size === "lg" ? (
        <span
          aria-hidden="true"
          className={cn(
            "flex aspect-square size-8 shrink-0 items-center justify-center rounded-sm text-xs",
            tone === "primary" ? "bg-sidebar-foreground text-sidebar" : "bg-sidebar-accent",
          )}
        >
          {media}
        </span>
      ) : (
        media
      )}
      <span className="grid flex-1 text-left leading-tight group-data-[collapsible=icon]:sr-only">
        <span className="truncate text-sm">{primary}</span>
        {secondary === undefined ? null : (
          <span className="truncate text-xs text-rail-muted">{secondary}</span>
        )}
      </span>
    </>
  );
}
