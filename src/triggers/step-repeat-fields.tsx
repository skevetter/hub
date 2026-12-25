import { useCallback, useMemo } from "react";

import { Disclosure } from "../components/app/disclosure.js";
import { FormField, type FieldControl } from "../components/app/form-field.js";
import { SegmentedControl, type SegmentedOption } from "../components/app/segmented-control.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.js";
import { sharedYamlField } from "./configuration/editor.js";
import {
  stepFormErrors,
  type TriggerStepField,
  type TriggerStepFormValue,
} from "./configuration/editor-steps.js";
import {
  patchStepAt,
  stepAt,
  stepFieldId,
  stepFieldKey,
  useFlaggedOpen,
  type StepFieldProps,
} from "./step-form-model.js";

/** A choice cannot be unpicked, so running once is a choice of its own. */
const ONCE = "__once__";

const EXHAUSTED_OPTIONS: readonly SegmentedOption[] = [
  { value: "fail", label: "Fail the run", hint: "The run does not finish." },
  { value: "continue", label: "Carry on", hint: "The run goes on to the next step." },
];

/** Run this step, and the ones before it that it names, again while something holds. */
export function StepRepeatFields(props: StepFieldProps) {
  const { form, errors, index } = props;
  const step = stepAt(form, index);
  // Moving or renaming a step can strand the range, so that is said at once.
  const stale =
    step.repeatFrom === ""
      ? undefined
      : stepFormErrors(form.steps)[stepFieldKey(index, "repeatFrom")];
  const flagged =
    stale !== undefined ||
    (["repeatWhile", "repeatMax"] as const).some(
      (field) => errors[stepFieldKey(index, field)] !== undefined,
    );
  const [open, setOpen] = useFlaggedOpen(flagged, step.repeatFrom !== "");
  return (
    <Disclosure
      id={stepFieldId("trigger-step-repeat", index)}
      open={open}
      onOpenChange={setOpen}
      title="Repeat"
      description="Run this step, and any before it, again while something is true."
    >
      <div className="grid gap-4">
        <RepeatFromField {...props} stale={stale} />
        {step.repeatFrom === "" ? null : <RepeatRangeFields {...props} />}
      </div>
    </Disclosure>
  );
}

function RepeatFromField({ stale, ...props }: StepFieldProps & { stale: string | undefined }) {
  const { form, index, onChange, errors } = props;
  const value = stepAt(form, index).repeatFrom;
  const earlier = useMemo(
    () => form.steps.slice(0, index + 1).map((step) => step.id),
    [form.steps, index],
  );
  const pick = useCallback(
    (next: string) => onChange(patchStepAt(form, index, { repeatFrom: next === ONCE ? "" : next })),
    [form, index, onChange],
  );
  const select = useCallback(
    (control: FieldControl) => (
      <Select value={value === "" ? ONCE : value} onValueChange={pick}>
        <SelectTrigger {...control}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ONCE}>Run once</SelectItem>
          {earlier.map((id, position) => (
            <SelectItem key={id} value={id}>
              {position === index ? "Repeat this step" : `Repeat from ${id}`}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    ),
    [value, pick, earlier, index],
  );
  const key = stepFieldKey(index, "repeatFrom");
  const error = errors[key] ?? stale;
  return (
    <FormField
      id={stepFieldId("trigger-step-repeat-from", index)}
      label="Repeat"
      description="The range ends at this step."
      {...sharedYamlField(form, key)}
      {...(error === undefined ? {} : { error })}
    >
      {select}
    </FormField>
  );
}

function RepeatRangeFields(props: StepFieldProps) {
  const { form, index, onChange } = props;
  const step = stepAt(form, index);
  const exhausted = useCallback(
    (value: string) =>
      onChange(
        patchStepAt(form, index, { repeatExhausted: value === "continue" ? "continue" : "fail" }),
      ),
    [form, index, onChange],
  );
  return (
    <>
      <RepeatTextField
        {...props}
        field="repeatWhile"
        label="Run again while"
        description="Checked after this step, for example ${{ steps.ci.outputs.conclusion == 'failure' }}."
      />
      <RepeatTextField
        {...props}
        field="repeatMax"
        label="Passes"
        description="The most times the range runs in all, from 2 to 10."
      />
      <fieldset
        disabled={sharedYamlField(form, stepFieldKey(index, "repeatExhausted")).disabled === true}
      >
        <SegmentedControl
          label="After the last pass"
          description="If it is still true after the last pass."
          value={step.repeatExhausted}
          onChange={exhausted}
          options={EXHAUSTED_OPTIONS}
        />
      </fieldset>
    </>
  );
}

function RepeatTextField({
  field,
  label,
  description,
  ...props
}: StepFieldProps & {
  field: Extract<TriggerStepField & keyof TriggerStepFormValue, "repeatWhile" | "repeatMax">;
  label: string;
  description: string;
}) {
  const { form, index, onChange, errors } = props;
  const change = useCallback(
    (value: string) => onChange(patchStepAt(form, index, { [field]: value })),
    [form, index, onChange, field],
  );
  const key = stepFieldKey(index, field);
  const error = errors[key];
  return (
    <FormField
      id={stepFieldId(`trigger-step-${field}`, index)}
      label={label}
      description={description}
      kind="text"
      name={field}
      value={stepAt(form, index)[field]}
      onChange={change}
      required
      {...sharedYamlField(form, key)}
      {...(error === undefined ? {} : { error })}
    />
  );
}
