import { CodeBlock, CopyButton } from "../components/app/copy-field.js";
import { Section } from "../components/app/section.js";
import type { RunDetailSnapshot } from "./run-events.js";

type Run = RunDetailSnapshot["run"];

export function promptAbsence(
  run: Pick<Run, "source" | "payloadExpiredAt">,
  runsNoAgent = false,
): string {
  if (run.payloadExpiredAt != null) {
    return "The prompt expired under this Hub's retention policy.";
  }
  if (run.source === "webhook.received") return "Prompts are not shown for webhook runs.";
  if (runsNoAgent) return "This run started without a message.";
  return "This run started without a message. Its agents follow the prompts in the trigger.";
}

export function RunPromptSection({ run, runsNoAgent }: { run: Run; runsNoAgent?: true }) {
  const { prompt } = run;
  return (
    <Section title="Prompt">
      {prompt === null ? (
        <p className="text-sm text-muted-foreground">{promptAbsence(run, runsNoAgent)}</p>
      ) : (
        <PromptText prompt={prompt} />
      )}
    </Section>
  );
}

function PromptText({ prompt }: { prompt: string }) {
  return (
    <div className="grid min-w-0 justify-items-start gap-2">
      <CodeBlock label="Run prompt">{prompt}</CodeBlock>
      <CopyButton label="prompt" value={prompt} />
    </div>
  );
}
