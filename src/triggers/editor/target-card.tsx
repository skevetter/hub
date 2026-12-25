import { Link } from "@tanstack/react-router";
import { Card } from "../../components/app/card.js";
import { Combobox, type ComboboxOption } from "../../components/app/combobox.js";
import { FormField } from "../../components/app/form-field.js";
import { Button } from "../../components/ui/button.js";
import { sharedYamlField, type TriggerFormValue } from "../configuration/editor.js";
import { RunLimitField } from "../steps-section.js";
import { StepLimitFields } from "../step-fields.js";
import { fieldError, type TriggerFieldProps } from "../step-form-model.js";
import { EDITOR_STEPS } from "./event-card.js";
import type { TriggerFormProps } from "./form.js";

/** Every form value the operator types into a control, i.e. everything but the event and the switch. */
type TriggerTextField = Exclude<
  {
    [Key in keyof TriggerFormValue]-?: TriggerFormValue[Key] extends string ? Key : never;
  }[keyof TriggerFormValue],
  "event"
>;

export function triggerFieldUpdate({
  form,
  onChange,
}: Pick<TriggerFieldProps, "form" | "onChange">) {
  return <Key extends keyof TriggerFormValue>(key: Key, value: TriggerFormValue[Key]) =>
    onChange({ ...form, [key]: value });
}

export function triggerTextField(props: Pick<TriggerFieldProps, "form" | "onChange">) {
  const update = triggerFieldUpdate(props);
  return (key: TriggerTextField) => (value: string) => update(key, value);
}

export function TriggerTargetCard({
  form,
  errors,
  snapshot,
  onChange,
  selected,
  listed,
}: Omit<TriggerFormProps, "triggerId" | "yaml"> & { selected: boolean; listed: boolean }) {
  const daemonOptions = snapshot.daemons.map((daemon) => ({
    value: daemon.slug,
    label: daemon.slug,
    detail: daemon.presence,
  }));
  const noDaemons = snapshot.daemons.length === 0;
  return (
    <Card
      title={EDITOR_STEPS.target.title}
      {...(noDaemons
        ? {
            description: NO_DAEMON_DESCRIPTION,
            action: (
              <Button asChild variant="outline" size="sm">
                <Link to={`/o/${snapshot.organization.slug}/daemons` as never}>Go to Daemons</Link>
              </Button>
            ),
          }
        : {})}
    >
      {noDaemons ? null : (
        <>
          <TargetDaemonField
            form={form}
            errors={errors}
            onChange={onChange}
            daemonOptions={daemonOptions}
          />
          {selected ? (
            <TargetRuntimeFields form={form} errors={errors} onChange={onChange} listed={listed} />
          ) : null}
          {selected ? <RunLimitField form={form} errors={errors} onChange={onChange} /> : null}
        </>
      )}
    </Card>
  );
}

function TargetDaemonField({
  form,
  errors,
  onChange,
  daemonOptions,
}: TriggerFieldProps & { daemonOptions: ComboboxOption[] }) {
  return (
    <FormField
      id="trigger-daemon"
      label="Run on daemon"
      required
      {...sharedYamlField(form, "daemon")}
      {...fieldError(errors, "daemon")}
    >
      {(control) => (
        <Combobox
          {...control}
          required
          value={form.daemon}
          options={daemonOptions}
          placeholder="Select a daemon"
          empty="No daemons found."
          onChange={(option) =>
            onChange({
              ...form,
              daemon: option.value,
              steps: form.steps.map((step) => ({
                ...step,
                agent: "",
                mode: "",
                thinkingOptionId: "",
                providerOptions: "",
              })),
            })
          }
        />
      )}
    </FormField>
  );
}

const AGENT_CWD_COPY =
  "Absolute path of the checkout on the daemon, for example /home/you/repo. The agents you can run are read from there.";

const SCRIPT_CWD_COPY =
  "Absolute path on the daemon's host, for example /home/you/repo. It must be an open project in Paseo.";

/** A single step keeps its limits here, with the directory. A list keeps them on each step. */
function TargetRuntimeFields({
  form,
  errors,
  onChange,
  listed,
}: TriggerFieldProps & { listed: boolean }) {
  const text = triggerTextField({ form, onChange });
  const scriptOnly = form.steps.every((step) => step.action === "script");
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <FormField
        id="trigger-cwd"
        label="Working directory"
        description={scriptOnly ? SCRIPT_CWD_COPY : AGENT_CWD_COPY}
        kind="text"
        name="cwd"
        value={form.cwd}
        onChange={text("cwd")}
        required
        {...sharedYamlField(form, "cwd")}
        {...fieldError(errors, "cwd")}
      />
      {listed ? null : (
        <StepLimitFields form={form} errors={errors} onChange={onChange} index={0} />
      )}
    </div>
  );
}

/** What the step says while the decision above it is still missing. */
const NO_DAEMON_DESCRIPTION =
  "No daemon is connected to this organization yet, and a trigger runs on a daemon.";
