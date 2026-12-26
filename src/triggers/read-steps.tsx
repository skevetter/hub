import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useEffect } from "react";
import { CodeBlock } from "../components/app/copy-field.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { LoadingLine } from "../components/app/loading.js";
import { Section } from "../components/app/section.js";
import { useSnapshotQuery } from "../queries/index.js";
import { lostManagerAccess, resetManagerQueries, stepsQueryKey } from "./editor-query.js";
import { triggerSteps } from "./functions.js";
import type { TriggerReadScope } from "./read-runs.js";
import type { TriggerStepsView, TriggerStepView } from "./step-view.js";

export function TriggerReadSteps({
  organizationSlug,
  triggerId,
  canManage,
}: TriggerReadScope & { canManage: boolean }) {
  const load = useServerFn(triggerSteps);
  const snapshot = useSnapshotQuery({
    queryKey: stepsQueryKey(organizationSlug, triggerId, canManage),
    withholdAfterRefusal: true,
    queryFn: ({ signal }) =>
      load({
        data: {
          organizationSlug,
          triggerId,
          ...(canManage ? {} : { redacted: true }),
        },
        signal,
      }),
  });
  const queryClient = useQueryClient();
  const reset = snapshot.refused || lostManagerAccess(canManage, snapshot.data ?? null);
  useEffect(() => {
    if (reset) void resetManagerQueries(queryClient, organizationSlug);
  }, [reset, queryClient, organizationSlug]);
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
      <HostSentence view={view} />
      <ol aria-label="Steps" className="grid divide-y divide-border">
        {view.steps.map((step, index) => (
          <TriggerStep key={step.id} step={step} position={index + 1} />
        ))}
      </ol>
    </Section>
  );
}

function HostSentence({ view }: { view: { daemon: string; cwd: string; steps: unknown[] } }) {
  const lead = view.steps.length === 1 ? "Runs" : "Run in order";
  return (
    <p className="text-base text-pretty wrap-anywhere text-muted-foreground">
      {lead} on <span className="font-mono">{view.daemon}</span> in{" "}
      <span className="font-mono">{view.cwd}</span>.
    </p>
  );
}

const TEXT_LABELS: Record<TriggerStepView["kind"], string> = {
  agent: "Prompt",
  script: "Script",
  request: "Request",
  notify: "Message",
  wait: "Message",
};

function kindLabel({ kind, wait }: TriggerStepView): string {
  if (kind === "request") return "HTTP request";
  if (kind === "notify") return "Notification";
  if (kind !== "wait") return "Script";
  if (wait === "github_checks") return "Waits for CI checks";
  return wait === "delay" ? "Waits for a set time" : "Waits for approval";
}

function textLabel({ kind, wait }: TriggerStepView): string {
  if (wait === "github_checks") return "Commit";
  return wait === "delay" ? "Delay" : TEXT_LABELS[kind];
}

function TriggerStep({ step, position }: { step: TriggerStepView; position: number }) {
  return (
    <li className="grid min-w-0 gap-2 py-4 first:pt-0 last:pb-0">
      <h3 className="wrap-anywhere">
        <span className="text-muted-foreground">{position}. </span>
        <span className="font-mono">{step.id}</span>
      </h3>
      <p className="text-sm wrap-anywhere text-muted-foreground">{step.agent ?? kindLabel(step)}</p>
      {step.condition === null ? null : (
        <p className="text-sm wrap-anywhere text-muted-foreground">
          Runs only if <span className="font-mono">{step.condition}</span>
        </p>
      )}
      {step.text === null ? null : (
        <CodeBlock label={`${textLabel(step)} of step ${step.id}`}>{step.text}</CodeBlock>
      )}
    </li>
  );
}
