import { describe, expect, it } from "vitest";
import { AgentReports } from "./agent-report.js";

interface Chunk {
  text: string;
  messageId: string;
}

function reportOf(...chunks: Chunk[]): string | undefined {
  const reports = new AgentReports();
  reports.recall(
    "execution",
    chunks.map(({ text, messageId }) => ({ type: "assistant_message", text, messageId })),
  );
  return reports.read("execution");
}

describe("agent reports and API error messages", () => {
  it("leaves out a later message that is an API error", () => {
    expect(
      reportOf(
        { text: "Looking into it.", messageId: "one" },
        { text: "API Error: 400 (private details)", messageId: "two" },
      ),
    ).toBe("Looking into it.");
  });

  it("leaves out an API error split across chunks", () => {
    expect(
      reportOf(
        { text: "API ", messageId: "one" },
        { text: "Error: 400 (private", messageId: "one" },
        { text: " details)", messageId: "one" },
      ),
    ).toBeUndefined();
  });

  it("keeps a message that quotes an API error on a later line", () => {
    const text = "I reproduced the issue:\nAPI Error: 500 from /orders";
    expect(reportOf({ text, messageId: "one" })).toBe(text);
  });

  it("keeps the end of what was said when it is long", () => {
    const report = reportOf(
      { text: "a".repeat(6_000), messageId: "one" },
      { text: "b".repeat(6_000), messageId: "two" },
    );
    expect(report).toBe(`${"a".repeat(1_998)}\n\n${"b".repeat(6_000)}`);
  });
});
