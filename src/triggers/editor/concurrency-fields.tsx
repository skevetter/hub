import { useState } from "react";
import { Disclosure } from "../../components/app/disclosure.js";
import { FormField } from "../../components/app/form-field.js";
import { SegmentedControl } from "../../components/app/segmented-control.js";
import { CONCURRENCY_MODES, type ConcurrencyMode } from "../../config/concurrency.js";
import { sharedYamlField, type ConcurrencyFormValue } from "../configuration/editor.js";
import { fieldError, type TriggerFieldProps } from "../step-form-model.js";

const NO_LIMIT: ConcurrencyFormValue = { limit: "", group: "", whenFull: "queue" };

const WHEN_FULL = [
  { value: "queue", label: "Wait", hint: "Newer runs wait their turn, oldest first." },
  {
    value: "cancel_running",
    label: "Cancel running",
    hint: "The newest run cancels what stands in its way.",
  },
  {
    value: "skip",
    label: "Skip",
    hint: "Events which arrive while it is full are recorded and start nothing.",
  },
];

export function ConcurrencyFields({ form, errors, onChange }: TriggerFieldProps) {
  const value = form.concurrency ?? NO_LIMIT;
  const [open, setOpen] = useState(value.limit !== "");
  const set = (change: Partial<ConcurrencyFormValue>) =>
    onChange({ ...form, concurrency: { ...value, ...change } });
  const shared = sharedYamlField(form, "concurrency");
  return (
    <Disclosure
      id="trigger-concurrency"
      title="Concurrency"
      description="Limit how many runs of this trigger go at once."
      open={open || errors.concurrency !== undefined}
      onOpenChange={setOpen}
    >
      <div className="grid gap-4">
        <FormField
          id="trigger-concurrency-limit"
          label="Runs at once"
          description="1 to 20. Leave blank for no limit."
          kind="number"
          name="concurrency-limit"
          value={value.limit}
          onChange={(limit) => set({ limit })}
          {...shared}
          {...fieldError(errors, "concurrency")}
        />
        {value.limit === "" ? null : (
          <>
            <FormField
              id="trigger-concurrency-group"
              label="Group"
              description="Optional. Runs with different values are counted apart, for example ${{ paseo.inputs.branch }}."
              kind="text"
              name="concurrency-group"
              value={value.group}
              onChange={(group) => set({ group })}
              {...shared}
            />
            <SegmentedControl
              label="When full"
              description="When full"
              value={value.whenFull}
              options={WHEN_FULL}
              onChange={(mode) => set({ whenFull: toMode(mode) })}
            />
          </>
        )}
      </div>
    </Disclosure>
  );
}

function toMode(value: string): ConcurrencyMode {
  return CONCURRENCY_MODES.find((mode) => mode === value) ?? "queue";
}
