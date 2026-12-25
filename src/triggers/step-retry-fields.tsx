import { useCallback } from "react";

import { CheckboxField } from "../components/app/checkbox-field.js";
import { Disclosure } from "../components/app/disclosure.js";
import { FormField, type FieldControl } from "../components/app/form-field.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.js";
import { DEFAULT_RETRY_DELAY, MAX_RETRY_ATTEMPTS } from "../config/retry.js";
import { sharedYamlField } from "./configuration/editor.js";
import {
  patchStepAt,
  stepAt,
  stepFieldId,
  stepFieldKey,
  useFlaggedOpen,
  type StepFieldProps,
} from "./step-form-model.js";

/** A choice cannot be unpicked, so not retrying is a choice of its own. */
const NEVER = "__never__";
const ATTEMPTS = Array.from({ length: MAX_RETRY_ATTEMPTS }, (_, index) => String(index + 1));

/** Try a step again after it fails for a passing reason. */
export function StepRetryFields(props: StepFieldProps) {
  const { form, errors, index } = props;
  const step = stepAt(form, index);
  const flagged = errors[stepFieldKey(index, "retryDelay")] !== undefined;
  const [open, setOpen] = useFlaggedOpen(flagged, step.retryMax !== "");
  return (
    <Disclosure
      id={stepFieldId("trigger-step-retry", index)}
      open={open}
      onOpenChange={setOpen}
      title="Retry"
      description="Try this step again when it fails for a passing reason. A retry may repeat what the first try did, such as a push, a comment or a call to another service."
    >
      <div className="grid gap-4">
        <RetryMaxField {...props} />
        {step.retryMax === "" ? null : <RetryDetailFields {...props} />}
      </div>
    </Disclosure>
  );
}

function RetryMaxField({ form, index, onChange, errors }: StepFieldProps) {
  const value = stepAt(form, index).retryMax;
  const pick = useCallback(
    (next: string) => onChange(patchStepAt(form, index, { retryMax: next === NEVER ? "" : next })),
    [form, index, onChange],
  );
  const select = useCallback(
    (control: FieldControl) => (
      <Select value={value === "" ? NEVER : value} onValueChange={pick}>
        <SelectTrigger {...control}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NEVER}>Do not retry</SelectItem>
          {ATTEMPTS.map((attempts) => (
            <SelectItem key={attempts} value={attempts}>
              {attempts}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    ),
    [value, pick],
  );
  const key = stepFieldKey(index, "retryMax");
  const error = errors[key];
  return (
    <FormField
      id={stepFieldId("trigger-step-retry-max", index)}
      label="Extra attempts"
      description="Passing reasons include an offline daemon, a busy service and a restart."
      {...sharedYamlField(form, key)}
      {...(error === undefined ? {} : { error })}
    >
      {select}
    </FormField>
  );
}

function RetryDetailFields({ form, index, onChange, errors }: StepFieldProps) {
  const step = stepAt(form, index);
  const delay = useCallback(
    (retryDelay: string) => onChange(patchStepAt(form, index, { retryDelay })),
    [form, index, onChange],
  );
  const any = useCallback(
    (retryAny: boolean) => onChange(patchStepAt(form, index, { retryAny })),
    [form, index, onChange],
  );
  const delayKey = stepFieldKey(index, "retryDelay");
  const error = errors[delayKey];
  return (
    <>
      <FormField
        id={stepFieldId("trigger-step-retry-delay", index)}
        label="Delay"
        description={`The wait before the first retry, ${DEFAULT_RETRY_DELAY} when empty. It doubles each time.`}
        kind="text"
        name="retryDelay"
        value={step.retryDelay}
        onChange={delay}
        {...sharedYamlField(form, delayKey)}
        {...(error === undefined ? {} : { error })}
      />
      <CheckboxField
        id={stepFieldId("trigger-step-retry-any", index)}
        label="Also retry failures of the step itself"
        description="Retries a wrong answer, a non-zero exit and a timeout too. Only for work that is safe to repeat."
        checked={step.retryAny}
        onChange={any}
        {...sharedYamlField(form, stepFieldKey(index, "retryAny"))}
      />
    </>
  );
}
