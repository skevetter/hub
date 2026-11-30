import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface HeaderTarget {
  element: HTMLDivElement | null;
  attach: (element: HTMLDivElement | null) => void;
}

const SiteHeaderActionsContext = createContext<HeaderTarget | null>(null);

export function SiteHeaderActionsProvider({ children }: { children: ReactNode }) {
  const [element, attach] = useState<HTMLDivElement | null>(null);
  const target = useMemo(() => ({ element, attach }), [element]);
  return (
    <SiteHeaderActionsContext.Provider value={target}>{children}</SiteHeaderActionsContext.Provider>
  );
}

/**
 * Route controls share the desktop header. From `sm` to `md` they get their own row
 * below the phone header. Below `sm` the route puts the controls in the page.
 */
export function SiteHeaderActionsTarget() {
  const target = useContext(SiteHeaderActionsContext);
  if (target === null) throw new Error("site header actions require their provider");
  return <div ref={target.attach} className="ml-auto hidden shrink-0 items-center gap-2 sm:flex" />;
}

export function SiteHeaderActions({ children }: { children: ReactNode }) {
  const element = useContext(SiteHeaderActionsContext)?.element ?? null;
  return element === null ? null : createPortal(children, element);
}
