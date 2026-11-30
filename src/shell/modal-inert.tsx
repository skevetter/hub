import { useEffect } from "react";

/**
 * An open menu or dialog marks the page it covers aria-hidden and traps focus, but leaves every
 * link and button in it tabbable. Mirroring the mark as `inert` takes them out of the tab order
 * and the accessibility tree together, and puts them back when the overlay closes.
 */
export function ModalInert() {
  useEffect(() => {
    const marked = new Set<Element>();
    const sync = () => syncInert(marked);
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ["data-aria-hidden"],
      subtree: true,
    });
    sync();
    return () => {
      observer.disconnect();
      for (const element of marked) element.removeAttribute("inert");
    };
  }, []);
  return null;
}

function syncInert(marked: Set<Element>): void {
  for (const element of Array.from(document.body.children)) {
    const hidden = element.getAttribute("data-aria-hidden") === "true";
    if (hidden && !marked.has(element)) {
      element.setAttribute("inert", "");
      marked.add(element);
    } else if (!hidden && marked.delete(element)) {
      element.removeAttribute("inert");
    }
  }
}
