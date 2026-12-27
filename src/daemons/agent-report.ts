import type { AgentEvent } from "./agents/index.js";

/** How much of what the agent said is kept, counted from the end. */
const MAX_REPORT_CHARS = 8_000;
const API_ERROR = "API Error:";

interface Message {
  text: string;
  messageId: string | undefined;
  opening: string;
  crossedTool: boolean;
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
    if (type === "tool_call") this.crossTool(executionId);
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
      if (type === "tool_call") this.crossTool(executionId);
      if (type !== "assistant_message" || text === undefined) continue;
      this.add(executionId, { text, messageId, sequence: undefined });
    }
  }

  private crossTool(executionId: string): void {
    const last = this.said.get(executionId)?.messages.at(-1);
    if (last !== undefined) last.crossedTool = true;
  }

  private add(executionId: string, part: Part): void {
    const before = this.said.get(executionId) ?? { messages: [], sequence: -1 };
    const sequence = part.sequence ?? before.sequence;
    if (part.sequence !== undefined && part.sequence <= before.sequence) return;
    const last = before.messages.at(-1);
    // Parts of one message join as they are; separate messages get a blank line between them.
    const joined = last !== undefined && continues(last, part) ? last : undefined;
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

/** Chunks without an ID are one message until a tool call, as in reply capture. */
function continues(last: Message, part: Part): boolean {
  if (part.messageId !== last.messageId) return false;
  if (part.messageId !== undefined) return true;
  return !last.crossedTool && !part.text.trimStart().startsWith(API_ERROR);
}

/** The daemon's own error messages hold raw provider text, so nothing of them is kept. */
function message(joined: Message | undefined, part: Part): Message {
  const opening = `${joined?.opening ?? ""}${part.text}`.trimStart().slice(0, API_ERROR.length);
  const text = `${joined?.text ?? ""}${part.text}`.slice(-MAX_REPORT_CHARS);
  return {
    text: opening === API_ERROR ? "" : text,
    messageId: part.messageId,
    opening,
    crossedTool: false,
  };
}

function newest(messages: Message[]): Message[] {
  let size = 0;
  const first = messages.findLastIndex((entry) => (size += entry.text.length) >= MAX_REPORT_CHARS);
  return messages.slice(Math.max(first, 0));
}

function assembled(messages: readonly Message[]): string {
  return messages
    .filter((entry) => entry.opening !== API_ERROR)
    .map((entry) => entry.text)
    .join("\n\n")
    .slice(-MAX_REPORT_CHARS);
}
