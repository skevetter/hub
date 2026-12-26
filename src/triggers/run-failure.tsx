import type { FailureExplanation } from "../run-timeline/explain.js";

/**
 * Why something failed: what happened, what to do, and the stored reason small underneath for
 * searching. A reason with no words of its own is shown as it is.
 */
export function RunFailure({
  reason,
  failure,
  brief = false,
}: {
  reason: string;
  failure?: FailureExplanation | undefined;
  /** For a table cell, where the advice is left to the page above it. */
  brief?: boolean;
}) {
  if (failure === undefined) return <p className="max-w-prose break-words">{reason}</p>;
  return (
    <div className="grid max-w-prose gap-1 break-words">
      <p>{failure.message}</p>
      {brief || failure.next === undefined ? null : <p>{failure.next}</p>}
      <p className="font-mono text-xs text-muted-foreground">{reason}</p>
    </div>
  );
}
