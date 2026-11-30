import { useServerFn } from "@tanstack/react-start";
import { Card } from "../components/app/card.js";
import { CodeBlock } from "../components/app/copy-field.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { LoadingLine } from "../components/app/loading.js";
import { Section } from "../components/app/section.js";
import { Steps } from "../components/app/steps.js";
import { useSnapshotQuery } from "../queries/index.js";
import { triggerSteps } from "./functions.js";
import type { TriggerReadScope } from "./read-runs.js";
import type { TriggerStepsView, TriggerStepView } from "./step-view.js";

export function TriggerReadSteps({ organizationSlug, triggerId }: TriggerReadScope) {
  const load = useServerFn(triggerSteps);
  const snapshot = useSnapshotQuery({
    queryKey: ["triggers", organizationSlug, "steps", triggerId],
    queryFn: () => load({ data: { organizationSlug, triggerId } }),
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
    <Section title="Steps" description={hostSentence(view)}>
      <Steps>
        {view.steps.map((step) => (
          <StepCard key={step.id} step={step} />
        ))}
      </Steps>
    </Section>
  );
}

function hostSentence({ daemon, cwd, steps }: { daemon: string; cwd: string; steps: unknown[] }) {
  const lead = steps.length === 1 ? "Runs" : "Run in order";
  return `${lead} on ${daemon} in ${cwd}.`;
}

function StepCard({ step }: { step: TriggerStepView }) {
  return (
    <Card title={step.id} description={step.agent ?? "Script"}>
      {step.condition === null ? null : (
        <p className="text-sm break-words text-muted-foreground">
          Runs only if <span className="font-mono">{step.condition}</span>
        </p>
      )}
      <CodeBlock label={`${step.kind === "script" ? "Script" : "Prompt"} of step ${step.id}`}>
        {step.text}
      </CodeBlock>
    </Card>
  );
}
