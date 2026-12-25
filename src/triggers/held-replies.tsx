import { CodeBlock } from "../components/app/copy-field.js";
import { Section } from "../components/app/section.js";
import { TwoLine } from "../components/app/two-line.js";
import { RecordList, RecordRow } from "../components/app/record-list.js";
import type { RunDetailSnapshot } from "./run-events.js";

const KIND_LABELS = {
  reply: "Reply",
  reaction: "Reaction",
  failure_report: "Failure report",
  progress: "Progress comment",
} as const;

/** What a test run kept from the event's source. */
export function WouldHaveSent({ detail }: { detail: RunDetailSnapshot }) {
  if (detail.run.test?.held !== true) return null;
  const held = detail.held ?? [];
  return (
    <Section title="Would have sent">
      {held.length === 0 ? (
        <p className="text-muted-foreground">
          Nothing so far. This is a test run, so Hub records its replies here and sends none.
        </p>
      ) : (
        <RecordList label="Would have sent">
          {held.map((message) => (
            <RecordRow key={`${message.kind}-${message.createdAt}-${message.body}`}>
              <div className="grid min-w-0 gap-2">
                <TwoLine primary={KIND_LABELS[message.kind]} secondary={message.destination} />
                {message.kind === "reply" || message.kind === "failure_report" ? (
                  <CodeBlock>{message.body}</CodeBlock>
                ) : (
                  <p className="break-words">{message.body}</p>
                )}
              </div>
            </RecordRow>
          ))}
        </RecordList>
      )}
    </Section>
  );
}
