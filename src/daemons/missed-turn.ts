import type { AgentTimelinePage } from "./agents/index.js";

/** How many of the newest timeline entries are read to find the turn a restart missed. */
export const MISSED_TURN_TIMELINE_LIMIT = 200;

export interface MissedTurn {
  /** The daemon recorded a normal end of the turn that answered this prompt. */
  completed: boolean;
  /** The agent's closing text: what it said after its last piece of work. */
  closing: { text: string; messageId: string | undefined } | undefined;
  /** The newest stream position the page covers. Older stream events repeat what it holds. */
  sequence: number | undefined;
}

type Entry = AgentTimelinePage["entries"][number];

/**
 * Reads what a turn did while Hub was not listening, from the newest timeline page.
 *
 * The timeline holds no turn events. The daemon stamps turn metrics on a turn's footer row only
 * when the turn completed normally, never when it failed or was canceled, so that stamp is the
 * one proof of a normal end. Anything that could be work or a failure after it makes the answer
 * "not completed", and the run keeps its idle timeout.
 *
 * Returns undefined when the page does not reach back to this execution's prompt.
 */
export function readMissedTurn(
  page: AgentTimelinePage,
  executionId: string,
): MissedTurn | undefined {
  if (page.hasNewer) return undefined;
  const prompt = page.entries.findLastIndex(({ item }) => isPrompt(item, executionId));
  if (prompt === -1) return undefined;
  const after = page.entries.slice(prompt + 1);
  const footer = after.findLastIndex(({ turnMetrics }) => (turnMetrics?.length ?? 0) > 0);
  return {
    completed: footer !== -1 && after.slice(footer + 1).every(isQuiet),
    closing: closingText(after),
    sequence: page.endCursor?.seq,
  };
}

/**
 * The tool calls of the turn that answered this prompt, as the daemon now holds them. Empty when
 * the page does not reach back to the prompt, since an earlier turn's calls could then be counted.
 */
export function toolCallsSincePrompt(page: AgentTimelinePage, executionId: string): Entry[] {
  const prompt = page.entries.findLastIndex(({ item }) => isPrompt(item, executionId));
  if (prompt === -1) return [];
  return page.entries.slice(prompt + 1).filter(({ item }) => item.type === "tool_call");
}

function isPrompt(item: Entry["item"], executionId: string): boolean {
  return (
    item.type === "user_message" &&
    (item.clientMessageId === executionId || item.messageId === executionId)
  );
}

/** Entries that can follow a finished turn without meaning anything else happened. */
function isQuiet({ item }: Entry): boolean {
  if (item.type === "notification") return item.level !== "error";
  return item.type === "reasoning" || item.type === "todo" || item.type === "compaction";
}

function closingText(entries: readonly Entry[]): MissedTurn["closing"] {
  const parts: string[] = [];
  let messageId: string | undefined;
  for (const { item } of entries.toReversed()) {
    if (item.type === "reasoning") continue;
    if (item.type !== "assistant_message") break;
    if (parts.length > 0 && item.messageId !== messageId) break;
    messageId = item.messageId;
    parts.unshift(item.text);
  }
  return parts.length === 0 ? undefined : { text: parts.join(""), messageId };
}
