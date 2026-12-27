import type { AgentEvent } from "./agents/index.js";

/** How much of what the agent said is kept, counted from the end. */
const MAX_REPORT_CHARS = 8_000;

interface Message {
  text: string;
  messageId: string | undefined;
  isApiError: boolean;
}

interface Said {
  messages: Message[];
  sequence: number;
}

interface Part {
  text: string;
  messageId: string | undefined;
  sequence: number | undefined;
}

/**
 * What each running agent has said, so a run that fails still shows what it found. An agent that
 * is stopped never gets to send its own report. Kept in memory: a restart of Hub loses it.
 */
export class AgentReports {
  private readonly said = new Map<string, Said>();

  observe(executionId: string, event: AgentEvent): void {
    if (event.type !== "agent_stream" || event.event.type !== "timeline") return;
    const { type, text, messageId } = event.event.item;
    if (type !== "assistant_message" || text === undefined) return;
    this.add(executionId, { text, messageId, sequence: event.seq });
  }

  /**
   * What the daemon holds of the current turn, for an agent Hub heard nothing from, such as one
   * whose words were said before Hub restarted.
   */
  recall(
    executionId: string,
    items: readonly { type: string; text?: string | undefined; messageId?: string | undefined }[],
  ): void {
    if (this.said.has(executionId)) return;
    const prompted = items.findLastIndex((item) => item.type === "user_message");
    for (const { type, text, messageId } of items.slice(prompted + 1)) {
      if (type !== "assistant_message" || text === undefined) continue;
      this.add(executionId, { text, messageId, sequence: undefined });
    }
  }

  private add(executionId: string, part: Part): void {
    const before = this.said.get(executionId) ?? { messages: [], sequence: -1 };
    const sequence = part.sequence ?? before.sequence;
    if (part.sequence !== undefined && part.sequence <= before.sequence) return;
    const last = before.messages.at(-1);
    // Parts of one message join as they are; separate messages get a blank line between them.
    const joined =
      part.messageId !== undefined && part.messageId === last?.messageId ? last : undefined;
    const earlier = joined === undefined ? before.messages : before.messages.slice(0, -1);
    this.said.set(executionId, {
      messages: newest([...earlier, message(joined, part)]),
      sequence,
    });
  }

  /** Text Postgres can store, or `undefined` when the agent said nothing. */
  read(executionId: string): string | undefined {
    const said = assembled(this.said.get(executionId)?.messages ?? []).replaceAll("\u0000", "");
    // The round trip replaces a surrogate the cut left without its pair.
    const text = Buffer.from(said, "utf8").toString("utf8").trim();
    return text === "" ? undefined : text;
  }

  clear(executionId: string): void {
    this.said.delete(executionId);
  }

  clearAll(): void {
    this.said.clear();
  }
}

/** The daemon's own error messages hold raw provider text, so nothing of them is kept. */
function message(joined: Message | undefined, part: Part): Message {
  const text = `${joined?.text ?? ""}${part.text}`;
  const isApiError = joined?.isApiError === true || text.trimStart().startsWith("API Error:");
  return {
    text: isApiError ? "" : text.slice(-MAX_REPORT_CHARS),
    messageId: part.messageId,
    isApiError,
  };
}

function newest(messages: Message[]): Message[] {
  let size = 0;
  const first = messages.findLastIndex((entry) => (size += entry.text.length) >= MAX_REPORT_CHARS);
  return messages.slice(Math.max(first, 0));
}

function assembled(messages: readonly Message[]): string {
  return messages
    .filter((entry) => !entry.isApiError)
    .map((entry) => entry.text)
    .join("\n\n")
    .slice(-MAX_REPORT_CHARS);
}
