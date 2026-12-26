import { useId, type ReactNode } from "react";

import { cn } from "../../lib/utils.js";

/**
 * A labelled group of related content. A titled section opens with the 2 px rule and a heading
 * in the strong voice; rules, not boxes, separate content. Owns its own bottom margin so callers
 * never add spacing between sections — the section decides how far apart sections sit.
 */
export function Section({
  title,
  label,
  description,
  action,
  children,
  className,
}: {
  title?: string;
  /** Names the region when the heading alone does not say which one it is. */
  label?: string;
  description?: string;
  /** A single trailing link or button, e.g. "View all". */
  action?: ReactNode;
  children: ReactNode;
  /** Placement in a parent grid only. Never used to change how the section looks. */
  className?: string;
}) {
  const titleId = useId();
  return (
    <section
      aria-label={label}
      aria-labelledby={title === undefined || label !== undefined ? undefined : titleId}
      className={cn("mb-10 grid min-w-0 gap-3 last:mb-0 md:mb-14", className)}
    >
      {title === undefined ? null : (
        <div className="flex min-w-0 items-start justify-between gap-4 border-t-2 border-foreground pt-3">
          <div className="grid min-w-0 gap-1">
            <h2 id={titleId} className="text-sm font-strong text-foreground">
              {title}
            </h2>
            {description === undefined ? null : (
              <p className="text-sm text-muted-foreground">{description}</p>
            )}
          </div>
          {action === undefined ? null : (
            <div className="shrink-0 [&>a]:inline-flex [&>a]:min-h-6 [&>a]:items-center max-md:[&>a]:min-h-11">
              {action}
            </div>
          )}
        </div>
      )}
      {children}
    </section>
  );
}
