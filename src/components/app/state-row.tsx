import type { ReactNode } from "react";

import { Skeleton } from "../ui/skeleton.js";
import { StateBlock } from "./state-block.js";
import type { StateView } from "./state-label.js";

// State, then the thing and what is in it. On a phone the state sits above.
const ROW =
  "grid min-w-0 grid-cols-1 items-start gap-x-6 gap-y-3 py-6 md:grid-cols-[10rem_minmax(0,1fr)]";
const BODY = "grid min-w-0 gap-3";

/** The ruled stack the rows sit in. */
export function StateRows({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-w-0 divide-y divide-border border-t-2 border-foreground">
      {children}
    </div>
  );
}

/**
 * A named thing on a page that has a state and holds more than one line: a provider and its
 * connections. A one-line record is a `RecordRow`.
 */
export function StateRow({
  state,
  title,
  icon,
  description,
  children,
}: {
  state: StateView;
  /** Also names the row's region. */
  title: string;
  icon: ReactNode;
  description: string;
  children?: ReactNode;
}) {
  return (
    <section aria-label={title} className={ROW}>
      <span className="justify-self-start">
        <StateBlock state={state} />
      </span>
      <div className={BODY}>
        <div className="grid min-w-0 gap-1">
          <div className="flex items-center gap-2.5">
            <span aria-hidden="true" className="flex shrink-0 items-center [&>svg]:size-4">
              {icon}
            </span>
            <h2 className="text-sm text-foreground">{title}</h2>
          </div>
          <p className="max-w-prose text-sm text-pretty text-muted-foreground">{description}</p>
        </div>
        {children}
      </div>
    </section>
  );
}

export function StateRowSkeleton() {
  return (
    <div aria-busy="true" className={ROW}>
      <Skeleton className="h-7 w-24" />
      <div className={BODY}>
        <Skeleton className="h-5 w-32" />
        <Skeleton className="h-5 w-full max-w-prose" />
      </div>
    </div>
  );
}
