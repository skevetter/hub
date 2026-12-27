import { RelativeTime } from "../components/app/relative-time.js";
import type { ConnectionStatus } from "./functions.js";

/** What became of the GitHub events Hub missed while it was restarting or out of reach. */
export function MissedEventNote({ status }: { status: ConnectionStatus["github"] }) {
  if (!("recovery" in status) || status.recovery === undefined) return null;
  const { recovered, failed, at } = status.recovery;
  return (
    <p className="text-xs text-muted-foreground">
      {sentence(recovered, failed)} <RelativeTime value={at} />.
    </p>
  );
}

function sentence(recovered: number, failed: number): string {
  if (recovered === 0) return `Could not recover ${events(failed)} Hub missed, last tried`;
  const missed = `Recovered ${events(recovered)} Hub missed`;
  return failed === 0 ? `${missed},` : `${missed} and could not recover ${failed}, last`;
}

function events(count: number): string {
  return count === 1 ? "1 event" : `${count} events`;
}
