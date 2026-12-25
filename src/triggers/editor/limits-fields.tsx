import { useState } from "react";
import { Disclosure } from "../../components/app/disclosure.js";
import { FormField } from "../../components/app/form-field.js";
import { LIMIT_KEYS, type LimitKey } from "../../config/limits.js";
import { limitError, NO_LIMITS } from "../configuration/editor-limits.js";
import { sharedYamlField } from "../configuration/editor.js";
import type { TriggerFieldProps } from "../step-form-model.js";

const FIELDS: Record<LimitKey, { label: string; description: string }> = {
  daily_cost_usd: {
    label: "Dollars in 24 hours",
    description:
      "0.10 to 1000. Counts the agent's own estimate, which can be too high for custom model names. Agents which report no cost count as nothing.",
  },
  daily_runs: {
    label: "Runs in 24 hours",
    description: "1 to 10000. This limit works without cost data.",
  },
  run_cost_usd: {
    label: "Dollars for one run",
    description:
      "0.10 to 1000 of the agent's own estimate. Checked before each step. A step in progress is not stopped.",
  },
  consecutive_failures: {
    label: "Failures in a row",
    description: "2 to 20. Pauses the trigger after this many runs did not finish.",
  },
};

export function LimitsFields({ form, errors, onChange }: TriggerFieldProps) {
  const value = form.limits ?? NO_LIMITS;
  const [open, setOpen] = useState(form.limits !== undefined);
  const shared = sharedYamlField(form, "limits");
  return (
    <Disclosure
      id="trigger-limits"
      title="Limits"
      description="Stop a trigger which spends too much or keeps failing."
      open={open || errors.limits !== undefined}
      onOpenChange={setOpen}
    >
      <div className="grid gap-4">
        {LIMIT_KEYS.map((key) => {
          const error = errors.limits === undefined ? undefined : limitError(value, key);
          return (
            <FormField
              key={key}
              id={`trigger-limits-${key}`}
              label={FIELDS[key].label}
              description={FIELDS[key].description}
              kind="number"
              name={`limits-${key}`}
              value={value[key]}
              onChange={(text) => onChange({ ...form, limits: { ...value, [key]: text } })}
              {...shared}
              {...(error === undefined ? {} : { error })}
            />
          );
        })}
      </div>
    </Disclosure>
  );
}
