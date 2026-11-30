import { useServerFn } from "@tanstack/react-start";
import { CodeBlock } from "../components/app/copy-field.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { LoadingLine } from "../components/app/loading.js";
import { Section } from "../components/app/section.js";
import { useSnapshotQuery } from "../queries/index.js";
import { triggerSteps } from "./functions.js";
import type { TriggerReadScope } from "./read-runs.js";
import type { TriggerStepsView, TriggerStepView } from "./step-view.js";

export function TriggerReadSteps({ organizationSlug, triggerId }: TriggerReadScope) {
  const load = useServerFn(triggerSteps);
  const snapshot = useSnapshotQuery({
    queryKey: ["triggers", organizationSlug, "steps", triggerId],
    queryFn: ({ signal }) => load({ data: { organizationSlug, triggerId }, signal }),
  });
  if (snapshot.status === "pending") {
    return (
      <Section title="Steps">
        <LoadingLine>Loading steps</LoadingLine>
      </Section>
    );
  }
  if (snapshot.status === "error") {
    return (
      <Section title="Steps">
        <FailureAlert
          title="Steps unavailable"
          error={snapshot.error}
          fallback="Hub couldn't load this trigger's steps."
          onRetry={snapshot.refetch}
        />
      </Section>
    );
  }
  return <TriggerStepsSection view={snapshot.data} />;
}

export function TriggerStepsSection({ view }: { view: TriggerStepsView | null }) {
  if (view === null || view.status === "unavailable") return null;
  return (
    <Section title="Steps">
      <p className="text-sm wrap-anywhere text-muted-foreground">{hostSentence(view)}</p>
      <ol aria-label="Steps" className="grid divide-y divide-border">
        {view.steps.map((step, index) => (
          <TriggerStep key={step.id} step={step} position={index + 1} />
        ))}
      </ol>
    </Section>
  );
}

function hostSentence({ daemon, cwd, steps }: { daemon: string; cwd: string; steps: unknown[] }) {
  const lead = steps.length === 1 ? "Runs" : "Run in order";
  return `${lead} on ${daemon} in ${cwd}.`;
}

function TriggerStep({ step, position }: { step: TriggerStepView; position: number }) {
  return (
    <li className="grid min-w-0 gap-2 py-4 first:pt-0 last:pb-0">
      <h3 className="text-sm wrap-anywhere text-foreground">
        <span className="text-muted-foreground">{position}. </span>
        <span className="font-mono">{step.id}</span>
      </h3>
      <p className="text-sm text-muted-foreground">{step.agent ?? "Script"}</p>
      {step.condition === null ? null : (
        <p className="text-sm wrap-anywhere text-muted-foreground">
          Runs only if <span className="font-mono">{step.condition}</span>
        </p>
      )}
      <CodeBlock label={`${step.kind === "script" ? "Script" : "Prompt"} of step ${step.id}`}>
        {step.text}
      </CodeBlock>
    </li>
  );
}
