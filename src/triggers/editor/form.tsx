import { LockKeyhole } from "lucide-react";
import { useState } from "react";
import { Card } from "../../components/app/card.js";
import { CheckboxField } from "../../components/app/checkbox-field.js";
import { FormField } from "../../components/app/form-field.js";
import { Steps } from "../../components/app/steps.js";
import {
  sharedYamlField,
  needsActorFilter,
  type TriggerFormValue,
} from "../configuration/editor.js";
import { isShorthandSteps } from "../configuration/editor-steps.js";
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
import { AccessCard, descriptionProp } from "./access-card.js";
import { ConcurrencyFields } from "./concurrency-fields.js";
import { LimitsFields } from "./limits-fields.js";
import { EDITOR_STEPS, TriggerEventCard } from "./event-card.js";
import { TriggerTargetCard, triggerFieldUpdate, triggerTextField } from "./target-card.js";

export type TriggerFormProps = TriggerFieldProps & {
  triggerId: string | undefined;
  snapshot: TriggerSnapshot;
  yaml: string;
};

export function TriggerForm({
  form,
  errors,
  triggerId,
  snapshot,
  yaml,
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
  const rows = useStepRows({ form, errors, onChange, onAdd: () => setListed(true) });
  const fields = { form, errors, onChange };
  const step = {
    ...fields,
    providerCatalog,
    connections: snapshot.connections,
    hasDaemon: selectedDaemon !== undefined,
  };
  return (
    <div className="grid gap-6">
      <TriggerIdentityFields {...fields} triggerId={triggerId} />
      <Steps>
        <TriggerEventCard
          form={form}
          errors={errors}
          connections={snapshot.connections}
          organizationSlug={snapshot.organization.slug}
          discoverChoices={snapshot.canManage}
          progressMessagesEnabled={snapshot.progressMessagesEnabled}
          onChange={onChange}
        />

        {needsActorFilter(form) ? (
          <AccessCard form={form} errors={errors} onChange={onChange} />
        ) : null}

        <TriggerTargetCard
          {...fields}
          snapshot={snapshot}
          selected={selectedDaemon !== undefined}
          listed={showList}
        />
        {stepCards({ listed: showList, rows, step })}
      </Steps>
      <StepListFooter rows={rows} count={form.steps.length} />
      <ConcurrencyFields {...fields} />
      <LimitsFields {...fields} />
      <TriggerExecutionNote steps={form.steps} />
    </div>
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
    <Card
      title={EDITOR_STEPS.agent.title}
      {...descriptionProp(
        agentStepDescription(step.form.steps[0]?.action ?? "prompt", step.hasDaemon),
      )}
    >
      <StepBody {...step} index={0} />
    </Card>
  );
}

const SCRIPT_NOTE =
  "Hub runs the script in a terminal on your daemon, with the daemon's environment. Keys and sandboxing stay on your compute.";

const AGENT_NOTE =
  "Hub launches the agent on your daemon. Keys, provider configuration, and sandboxing stay on your compute.";

const MIXED_NOTE =
  "Hub runs scripts in a terminal on your daemon and launches agents there. Keys, provider configuration, and sandboxing stay on your compute.";

function executionNote(steps: TriggerFormValue["steps"]): string {
  const scripts = steps.filter((step) => step.action === "script").length;
  if (scripts === 0) return AGENT_NOTE;
  return steps.some((step) => step.action === "prompt") ? MIXED_NOTE : SCRIPT_NOTE;
}

function TriggerExecutionNote({ steps }: { steps: TriggerFormValue["steps"] }) {
  return (
    <Card>
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <LockKeyhole aria-hidden="true" className="size-4 shrink-0 text-link" />
        {executionNote(steps)}
      </p>
    </Card>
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
    <Card>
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
          description="Immutable identifier within this organization."
          kind="text"
          name="id"
          value={triggerId ?? "Assigned when saved"}
          disabled
        />
      </div>
      <CheckboxField
        id="trigger-enabled"
        label="Enabled"
        description="A disabled trigger keeps its configuration and stops responding to events."
        checked={form.enabled}
        {...sharedYamlField(form, "enabled")}
        onChange={(checked) => update("enabled", checked)}
      />
    </Card>
  );
}
