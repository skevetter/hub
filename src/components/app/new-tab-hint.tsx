/**
 * Tells a screen reader that a link leaves this tab. Put it last inside the link, so the link's
 * visible text still starts its accessible name.
 */
export function NewTabHint() {
  return <span className="sr-only"> (opens in a new tab)</span>;
}
