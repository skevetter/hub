import { useEffect } from "react";

/**
 * An open menu or dialog marks the parts of the page around it aria-hidden, at every level it
 * sits under, and traps focus, but leaves every link and button in them tabbable. Mirroring the
 * mark as `inert` takes them out of the tab order and the accessibility tree together, and puts
 * them back when the overlay closes.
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
  const hidden = new Set(document.querySelectorAll('[data-aria-hidden="true"]'));
  for (const element of hidden) {
    if (marked.has(element)) continue;
    element.setAttribute("inert", "");
    marked.add(element);
  }
  for (const element of marked) {
    if (hidden.has(element)) continue;
    element.removeAttribute("inert");
    marked.delete(element);
  }
}
