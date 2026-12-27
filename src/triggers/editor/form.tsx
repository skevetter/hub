import { LockKeyhole } from "lucide-react";
import { useState, type ReactNode } from "react";
import { CheckboxField } from "../../components/app/checkbox-field.js";
import { FormField } from "../../components/app/form-field.js";
import { Section } from "../../components/app/section.js";
import { Steps } from "../../components/app/steps.js";
import { EditorPart } from "../editor-part.js";
import { sharedYamlField, type TriggerFormValue } from "../configuration/editor.js";
import { isShorthandSteps } from "../configuration/editor-step-yaml.js";
import {
  StepBody,
  StepCard,
  StepListFooter,
  useStepRows,
  type StepRows,
} from "../steps-section.js";
import { agentStepDescription, type StepAgentProps } from "../step-fields.js";
import {
  fieldError,
  startsAsList,
  yamlListsSteps,
  type TriggerFieldProps,
} from "../step-form-model.js";
import { useDaemonProviderCatalog } from "../use-daemon-provider-catalog.js";
import type { TriggerSnapshot } from "../functions.js";
import { descriptionProp, SharedAccessCard } from "./access-card.js";
import { ConcurrencyFields } from "./concurrency-fields.js";
import { LimitsFields } from "./limits-fields.js";
import { EDITOR_STEPS, TriggerEventCard, useSplitAudience } from "./event-card.js";
import { TriggerTargetCard, triggerFieldUpdate, triggerTextField } from "./target-card.js";

export type TriggerFormProps = TriggerFieldProps & {
  triggerId: string | undefined;
  snapshot: TriggerSnapshot;
  yaml: string;
  /** Adds to the step list from the service catalog. */
  addFromService?: ReactNode;
};

export function TriggerForm({
  form,
  errors,
  triggerId,
  snapshot,
  yaml,
  addFromService,
  onChange,
}: TriggerFormProps) {
  const selectedDaemon = snapshot.daemons.find((daemon) => daemon.slug === form.daemon);
  const hasAgent = form.steps.some((step) => step.action === "prompt");
  const providerCatalog = useDaemonProviderCatalog(
    snapshot.organization.slug,
    hasAgent ? selectedDaemon?.id : undefined,
    form.cwd,
  );
  // Once a trigger lists its steps it keeps listing them, so removing down to one step does not
  // swap the card the reader is editing for a different one.
  const [listed, setListed] = useState(() =>
    startsAsList(form.steps, isShorthandSteps(form.steps) && !yamlListsSteps(yaml)),
  );
  const showList = listed || form.steps.length > 1;
  const rows = useStepRows({
    form,
    errors,
    onChange,
    onAdd: () => setListed(true),
  });
  const fields = { form, errors, onChange };
  const step = {
    ...fields,
    providerCatalog,
    connections: snapshot.connections,
    hasDaemon: selectedDaemon !== undefined,
  };
  return (
    <div className="grid">
      <Section>
        <TriggerIdentityFields {...fields} triggerId={triggerId} />
      </Section>
      <TriggerSteps
        {...fields}
        snapshot={snapshot}
        selected={selectedDaemon !== undefined}
        listed={showList}
        rows={rows}
        step={step}
        addFromService={addFromService}
      />
      <Section>
        <ConcurrencyFields {...fields} />
        <LimitsFields {...fields} />
        <TriggerExecutionNote steps={form.steps} />
      </Section>
    </div>
  );
}

/** The numbered parts: what starts a run, who may, where it goes and what it does there. */
function TriggerSteps({
  form,
  errors,
  onChange,
  snapshot,
  selected,
  listed,
  rows,
  step,
  addFromService,
}: TriggerFieldProps & {
  snapshot: TriggerSnapshot;
  selected: boolean;
  listed: boolean;
  rows: StepRows;
  step: Omit<StepAgentProps, "index"> & { hasDaemon: boolean };
  addFromService: ReactNode;
}) {
  const fields = { form, errors, onChange };
  const split = useSplitAudience(form);
  return (
    <Section>
      <Steps>
        <TriggerEventCard
          {...fields}
          connections={snapshot.connections}
          organizationSlug={snapshot.organization.slug}
          discoverChoices={snapshot.canManage}
          progressMessagesEnabled={snapshot.progressMessagesEnabled}
          splitAudience={split}
        />
        {split ? null : <SharedAccessCard {...fields} />}
        <TriggerTargetCard {...fields} snapshot={snapshot} selected={selected} listed={listed} />
        {stepCards({ listed, rows, step })}
      </Steps>
      <StepListFooter rows={rows} count={form.steps.length} beside={addFromService} />
    </Section>
  );
}

/** A plain function, not a component: `Steps` numbers each card it is handed as its own row. */
function stepCards({
  listed,
  rows,
  step,
}: {
  listed: boolean;
  rows: StepRows;
  step: Omit<StepAgentProps, "index"> & { hasDaemon: boolean };
}) {
  if (listed) {
    return step.form.steps.map((_, index) => (
      <StepCard key={rows.keys[index] ?? String(index)} {...step} index={index} rows={rows} />
    ));
  }
  return (
    <EditorPart
      title={EDITOR_STEPS.agent.title}
      {...descriptionProp(
        agentStepDescription(step.form.steps[0]?.action ?? "prompt", step.hasDaemon),
      )}
    >
      <StepBody {...step} index={0} />
    </EditorPart>
  );
}

const SCRIPT_NOTE =
  "Hub runs the script in a terminal on your daemon, with the daemon's environment. Keys and sandboxing stay on your compute.";

const AGENT_NOTE =
  "Hub launches the agent on your daemon. Keys, provider configuration, and sandboxing stay on your compute.";

const HUB_NOTE =
  "Hub performs these steps itself. Stored keys and connection tokens stay on the Hub.";

const MIXED_NOTE =
  "Hub runs scripts in a terminal on your daemon and launches agents there. Keys, provider configuration, and sandboxing stay on your compute.";

function executionNote(steps: TriggerFormValue["steps"]): string {
  const scripts = steps.filter((step) => step.action === "script").length;
  if (steps.every((step) => step.action === "request" || step.action === "notify")) return HUB_NOTE;
  if (scripts === 0) return AGENT_NOTE;
  return steps.some((step) => step.action === "prompt") ? MIXED_NOTE : SCRIPT_NOTE;
}

function TriggerExecutionNote({ steps }: { steps: TriggerFormValue["steps"] }) {
  return (
    <p className="flex items-center gap-2 text-sm text-muted-foreground">
      <LockKeyhole aria-hidden="true" className="size-4 shrink-0" />
      {executionNote(steps)}
    </p>
  );
}

function TriggerIdentityFields({
  form,
  errors,
  triggerId,
  onChange,
}: TriggerFieldProps & Pick<TriggerFormProps, "triggerId">) {
  const update = triggerFieldUpdate({ form, onChange });
  const text = triggerTextField({ form, onChange });
  return (
    <div className="grid gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <FormField
          id="trigger-name"
          label="Trigger name"
          description="Lowercase identifier with hyphens, for example slack-triage."
          kind="text"
          name="name"
          value={form.name}
          onChange={text("name")}
          required
          {...sharedYamlField(form, "name")}
          {...fieldError(errors, "name")}
        />
        <FormField
          id="trigger-id"
          label="Trigger ID"
          {...(triggerId === undefined
            ? {}
            : { description: "Immutable identifier within this organization." })}
          kind="text"
          name="id"
          value={triggerId ?? "Assigned when saved"}
          disabled
        />
      </div>
      <CheckboxField
        id="trigger-enabled"
        label="Enabled"
        description="Off keeps the configuration and ignores events."
        checked={form.enabled}
        {...sharedYamlField(form, "enabled")}
        onChange={(checked) => update("enabled", checked)}
      />
    </div>
  );
}
