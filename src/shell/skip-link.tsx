import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";

export const CONTENT_ID = "content";

/**
 * An open menu hides the page from assistive technology with aria-hidden. Focus is trapped in the
 * menu then, so the link leaves the tab order until the menu closes.
 */
function useInHiddenRegion() {
  const ref = useRef<HTMLAnchorElement | null>(null);
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    const measure = () => setHidden(ref.current?.closest('[aria-hidden="true"]') != null);
    const observer = new MutationObserver(measure);
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ["aria-hidden"],
      subtree: true,
    });
    return () => observer.disconnect();
  }, []);
  return { ref, hidden };
}

/**
 * The first stop for a keyboard: past the sidebar, straight to the page. Invisible until it has
 * focus. It moves focus itself rather than following a fragment, because a fragment is a
 * navigation to the router and the page would be read again from its title.
 */
export function SkipLink() {
  const skip = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    document.getElementById(CONTENT_ID)?.focus();
  }, []);
  const { ref, hidden } = useInHiddenRegion();
  return (
    <a
      ref={ref}
      tabIndex={hidden ? -1 : undefined}
      href={`#${CONTENT_ID}`}
      onClick={skip}
      className="sr-only focus-visible:not-sr-only focus-visible:fixed focus-visible:top-2 focus-visible:left-2 focus-visible:z-50 focus-visible:rounded-sm focus-visible:bg-popover focus-visible:px-3 focus-visible:py-2 focus-visible:text-sm focus-visible:text-foreground focus-visible:shadow-floating"
    >
      Skip to content
    </a>
  );
}
