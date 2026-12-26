import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils.js";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.js";

interface DisclosureProps {
  id: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The brand mark. Decorative; the title carries the name. */
  media?: ReactNode;
  title: string;
  description?: string;
  /** The single status indicator, rendered before the chevron. */
  status?: ReactNode;
  children: ReactNode;
}

/**
 * A ruled row whose header is the whole open/close target. One with a brand mark is a provider on
 * Connections and keeps its bordered box until that screen is rebuilt. Independent by
 * construction: each one owns its own `open`, so several can stand side by side without an
 * accordion's single-open rule closing the section someone is still typing into.
 *
 * The body is force-mounted: a half-filled form has to survive being collapsed, which a
 * conditionally rendered body cannot do. Radix hides it with `hidden`, so a collapsed section
 * is still invisible to sighted users, assistive technology, and test visibility checks.
 */
export function Disclosure({ id, open, onOpenChange, children, ...heading }: DisclosureProps) {
  const headerId = `${id}-header`;
  const bodyId = `${id}-body`;
  const boxed = heading.media !== undefined;
  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      className={cn("min-w-0", boxed ? "rounded-sm border bg-card" : "border-t")}
      data-provider={id}
    >
      <DisclosureTrigger {...heading} open={open} headerId={headerId} bodyId={bodyId} />
      {/* `forceMount` keeps the body in the DOM but stops Radix hiding it, so the closed state
          is ours to apply. `display: none` is what removes it from the page, the accessibility
          tree, and the tab order while leaving every typed value intact. */}
      <CollapsibleContent
        forceMount
        id={bodyId}
        role="region"
        aria-labelledby={headerId}
        className={cn(
          "min-w-0 overflow-hidden data-[state=closed]:hidden",
          boxed ? "border-t px-4 py-4" : "pt-2 pb-4",
        )}
      >
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

type DisclosureTriggerProps = Pick<
  DisclosureProps,
  "open" | "media" | "title" | "description" | "status"
> & {
  headerId: string;
  bodyId: string;
};

function DisclosureTrigger({
  open,
  headerId,
  bodyId,
  media,
  title,
  description,
  status,
}: DisclosureTriggerProps) {
  // An empty media column would still indent the title by the column gap.
  const compact = media === undefined ? COMPACT_WITHOUT_MEDIA : COMPACT_WITH_MEDIA;
  return (
    <CollapsibleTrigger
      id={headerId}
      aria-controls={bodyId}
      className={cn(
        "grid w-full items-center gap-x-3 gap-y-1 rounded-sm text-left sm:flex sm:gap-3",
        media === undefined ? "py-2" : "px-4 py-3",
        compact.columns,
        "hover:bg-accent",
      )}
    >
      {media === undefined ? null : (
        <span aria-hidden="true" className="flex shrink-0 items-center">
          {media}
        </span>
      )}
      <span className="contents sm:grid sm:min-w-0 sm:flex-1 sm:gap-0.5">
        <span className={cn(TITLE, compact.title)}>{title}</span>
        {description === undefined ? null : (
          <span
            className={cn(
              "row-start-2 text-sm text-muted-foreground sm:col-auto sm:row-auto",
              compact.full,
            )}
          >
            {description}
          </span>
        )}
      </span>
      <span className="contents sm:flex sm:shrink-0 sm:items-center sm:gap-2">
        {status === undefined ? null : (
          <span
            className={cn("row-start-3 justify-self-start sm:col-auto sm:row-auto", compact.full)}
          >
            {status}
          </span>
        )}
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "row-start-1 size-4 text-muted-foreground transition-transform sm:col-auto sm:row-auto",
            compact.chevron,
            open ? "rotate-180" : "",
          )}
        />
      </span>
    </CollapsibleTrigger>
  );
}

/** A title is never cut. In a table cell it keeps to one line and the column makes room. */
const TITLE =
  "row-start-1 text-sm wrap-break-word in-data-[slot=fill-cell]:whitespace-nowrap sm:col-auto sm:row-auto";

/** Where the title, the stacked lines, and the chevron sit in the compact header's grid. */
const COMPACT_WITH_MEDIA = {
  columns: "grid-cols-[auto_minmax(0,1fr)_auto]",
  title: "col-start-2",
  full: "col-span-3",
  chevron: "col-start-3",
} as const;

const COMPACT_WITHOUT_MEDIA = {
  columns: "grid-cols-[minmax(0,1fr)_auto]",
  title: "col-start-1",
  full: "col-span-2",
  chevron: "col-start-2",
} as const;
