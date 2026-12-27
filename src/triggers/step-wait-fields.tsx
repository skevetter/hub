import { useCallback, useMemo } from "react";

import { Combobox, type ComboboxOption } from "../components/app/combobox.js";
import { FormField, type FieldControl } from "../components/app/form-field.js";
import { SegmentedControl, type SegmentedOption } from "../components/app/segmented-control.js";
import { changeWaitKind } from "./configuration/editor-step-list.js";
import type { TriggerWaitKind } from "./configuration/editor-steps.js";
import { sharedYamlField } from "./configuration/editor.js";
import type { TriggerSnapshot } from "./functions.js";
import { stepFieldState, stepUpdate } from "./step-fields.js";
import { stepAt, stepFieldId, stepFieldKey, type StepFieldProps } from "./step-form-model.js";

const WAIT_OPTIONS: readonly SegmentedOption[] = [
  {
    value: "approval",
    label: "Approval",
    hint: "The run waits until an owner, an admin or its starter approves or rejects it.",
  },
  { value: "delay", label: "Delay", hint: "The run waits this long, then carries on." },
  {
    value: "github_checks",
    label: "CI checks",
    hint: "The run waits for the GitHub Actions workflows of a commit, then carries on.",
  },
];

function parseKind(value: string): TriggerWaitKind {
  if (value === "delay" || value === "github_checks") return value;
  return "approval";
}

export interface StepWaitProps extends StepFieldProps {
  connections: TriggerSnapshot["connections"];
}

/** What a wait step waits for, and what that kind of wait needs. */
export function StepWaitFields({ connections, ...props }: StepWaitProps) {
  const { form, index, onChange } = props;
  const { waitKind } = stepAt(form, index);
  const kind = stepFieldState(props, "waitKind");
  const changeKind = useCallback(
    (value: string) => onChange(changeWaitKind(form, index, parseKind(value))),
    [form, index, onChange],
  );
  return (
    <>
      <fieldset disabled={kind.disabled}>
        <SegmentedControl
          label="Wait for"
          description="Wait for"
          value={waitKind}
          onChange={changeKind}
          options={WAIT_OPTIONS}
        />
      </fieldset>
      {waitKind === "approval" ? (
        <WaitTextField
          {...props}
          field="waitMessage"
          id="trigger-wait-message"
          label="Message"
          description="Shown to the approver. It can read ${{ paseo.inputs.name }} and earlier steps' outputs."
          multiline
        />
      ) : null}
      {waitKind === "delay" ? (
        <WaitTextField
          {...props}
          field="waitDelay"
          id="trigger-wait-delay"
          label="Delay"
          description="From 1s to 24h, for example 10m."
          required
        />
      ) : null}
      {waitKind === "github_checks" ? <ChecksFields {...props} connections={connections} /> : null}
    </>
  );
}

interface WaitTextFieldProps extends StepFieldProps {
  field: "waitMessage" | "waitDelay" | "waitRepo" | "waitRef" | "waitWorkflows" | "waitPoll";
  id: string;
  label: string;
  description: string;
  required?: boolean;
  multiline?: boolean;
}

function WaitTextField({
  field,
  id,
  label,
  description,
  required,
  multiline,
  ...props
}: WaitTextFieldProps) {
  const { form, index, onChange } = props;
  const change = useCallback(
    (value: string) => stepUpdate({ ...props, form, index, onChange })(field, value),
    [props, form, index, onChange, field],
  );
  return (
    <FormField
      id={stepFieldId(id, index)}
      label={label}
      description={description}
      kind={multiline === true ? "multiline" : "text"}
      name={field}
      value={stepAt(form, index)[field]}
      onChange={change}
      required={required === true}
      {...stepFieldState(props, field)}
    />
  );
}

function ChecksFields({ connections, ...props }: StepWaitProps) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <ConnectionField {...props} connections={connections} />
      <WaitTextField
        {...props}
        field="waitRepo"
        id="trigger-wait-repo"
        label="Repository"
        description="owner/name. It can read inputs and earlier steps' outputs."
        required
      />
      <WaitTextField
        {...props}
        field="waitRef"
        id="trigger-wait-ref"
        label="Commit or branch"
        description="A commit SHA or a branch name, for example ${{ steps.push.outputs.sha }}."
        required
      />
      <WaitTextField
        {...props}
        field="waitWorkflows"
        id="trigger-wait-workflows"
        label="Workflows"
        description="Comma-separated workflow names. Leave empty to wait for every workflow."
      />
      <WaitTextField
        {...props}
        field="waitPoll"
        id="trigger-wait-poll"
        label="Check every"
        description="From 15s to 5m. Leave empty for 30s."
      />
    </div>
  );
}

function ConnectionField({ connections, ...props }: StepWaitProps) {
  const { form, index, onChange } = props;
  const value = stepAt(form, index).waitConnection;
  const options = useMemo(
    () =>
      connections
        .filter((connection) => connection.provider === "github")
        .map((connection) => ({ value: connection.slug, label: connection.label })),
    [connections],
  );
  const change = useCallback(
    (option: ComboboxOption) =>
      stepUpdate({ ...props, form, index, onChange })("waitConnection", option.value),
    [props, form, index, onChange],
  );
  const combobox = useCallback(
    (control: FieldControl) => (
      <Combobox
        {...control}
        value={value}
        options={options}
        placeholder="Select a GitHub connection"
        empty="No GitHub connections found."
        onChange={change}
      />
    ),
    [value, options, change],
  );
  return (
    <FormField
      id={stepFieldId("trigger-wait-connection", index)}
      label="GitHub connection"
      description="Its token reads the workflow runs. No step receives it."
      required
      {...sharedYamlField(form, stepFieldKey(index, "waitConnection"))}
      {...stepFieldState(props, "waitConnection")}
    >
      {combobox}
    </FormField>
  );
}
