import { useCallback, useState, type ReactNode, type SubmitEvent } from "react";
import { CheckboxField } from "../components/app/checkbox-field.js";
import { FailureAlert } from "../components/app/failure-alert.js";
import { FormDialog } from "../components/app/form-dialog.js";
import { FormField } from "../components/app/form-field.js";
import { Button } from "../components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.js";
import {
  formErrors,
  initialValues,
  inputPayload,
  keepLastValues,
  readLastValues,
  rejectionErrors,
  type RunNowForm,
  type RunNowInput,
  type RunNowPayload,
  type RunNowValues,
} from "./run-now-form.js";

export type RunNowOutcome =
  | { status: "started" }
  | {
      status: "failed";
      message: string;
      issues?: readonly { path: readonly (string | number)[]; message: string }[] | undefined;
    };

interface RunNowDialogProps {
  triggerId: string;
  form: RunNowForm;
  /** The trigger runs a script, which the reader is told before starting it. */
  script?: boolean;
  open: boolean;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  run: (input?: RunNowPayload) => Promise<RunNowOutcome>;
}

/** Mounted only while open, so each opening starts from the declared defaults. */
export function RunNowDialog(props: RunNowDialogProps) {
  const { form, script = false, open, busy, onOpenChange } = props;
  const dialog = useRunNowDialog(props);
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Run now"
      {...(script ? { description: "This runs a script on the daemon host." } : {})}
      label="Run now"
      submitLabel="Start run"
      busy={busy}
      onSubmit={dialog.submit}
    >
      {dialog.last === undefined ? null : (
        <Button type="button" variant="outline" onClick={dialog.useLast}>
          Use the last values
        </Button>
      )}
      {form.inputs.map((input) => (
        <InputField
          key={input.name}
          input={input}
          value={dialog.values[input.name]}
          error={dialog.errors[input.name]}
          onChange={dialog.change}
        />
      ))}
      {form.prompt ? (
        <PromptField error={dialog.errors["message"]} onChange={dialog.write} />
      ) : null}
      {dialog.failure === undefined ? null : (
        <FailureAlert title="Run not started" error={undefined} fallback={dialog.failure} />
      )}
    </FormDialog>
  );
}

function useRunNowDialog({ triggerId, form, onOpenChange, run }: RunNowDialogProps) {
  const [last] = useState(() => readLastValues(triggerId));
  const [values, setValues] = useState<RunNowValues>(() => initialValues(form));
  const [prompt, write] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<string>();

  const change = useCallback((name: string, value: string | boolean) => {
    setValues((current) => ({ ...current, [name]: value }));
    setErrors(({ [name]: _corrected, ...rest }) => rest);
  }, []);
  const useLast = useCallback(() => {
    setValues(initialValues(form, last));
    setErrors({});
  }, [form, last]);
  const submit = useCallback(
    (event: SubmitEvent<HTMLFormElement>) => {
      event.preventDefault();
      const invalid = formErrors(form, values);
      setErrors(invalid);
      setFailure(undefined);
      if (Object.keys(invalid).length > 0) return;
      const payload = inputPayload(form, values);
      const sent = prompt.trim() === "" ? payload : { ...payload, message: prompt };
      // With nothing to fill in, the run is the same one a click would have started.
      const empty = form.inputs.length === 0 && !form.prompt;
      void run(empty ? undefined : sent).then((outcome) => {
        if (outcome.status === "started") {
          keepLastValues(triggerId, payload);
          return onOpenChange(false);
        }
        const refused = rejectionErrors(form, outcome.issues ?? []);
        setErrors(refused.fields);
        if (Object.keys(refused.fields).length === 0) {
          setFailure(refused.other.join(" ") || outcome.message);
        }
        return undefined;
      });
    },
    [triggerId, form, values, prompt, run, onOpenChange],
  );

  return { last, values, write, errors, failure, change, useLast, submit };
}

interface InputFieldProps {
  input: RunNowInput;
  value: string | boolean | undefined;
  error: string | undefined;
  onChange: (name: string, value: string | boolean) => void;
}

function InputField({ input, value, error, onChange }: InputFieldProps) {
  const { name, type, choices } = input;
  const emit = useCallback((next: string | boolean) => onChange(name, next), [name, onChange]);
  if (type === "boolean") {
    return (
      <CheckboxField
        id={`run-input-${name}`}
        label={name}
        {...(error === undefined ? {} : { description: error })}
        checked={value === true}
        onChange={emit}
      />
    );
  }
  const text = typeof value === "string" ? value : "";
  if (choices !== undefined) {
    return <ChoiceField input={input} error={error} value={text} onChange={emit} />;
  }
  return <TextInput input={input} error={error} value={text} onChange={emit} />;
}

interface ControlProps {
  input: RunNowInput;
  value: string;
  error: string | undefined;
  onChange: (value: string) => void;
}

/** A default fills the control, so only a value with none is required of the reader. */
function fieldFrame({ name, required, default: preset }: RunNowInput, error: string | undefined) {
  return {
    id: `run-input-${name}`,
    label: name,
    required: required && preset === undefined,
    ...(required || preset !== undefined ? {} : { description: "Optional" }),
    ...(error === undefined ? {} : { error }),
  };
}

function TextInput({ input, value, error, onChange }: ControlProps) {
  const multiline = typeof input.default === "string" && input.default.includes("\n");
  return (
    <FormField
      {...fieldFrame(input, error)}
      name={input.name}
      kind={multiline ? "multiline" : "text"}
      {...(input.type === "number" ? { inputMode: "decimal" as const } : {})}
      value={value}
      onChange={onChange}
    />
  );
}

/** A choice cannot be unpicked, so an optional one offers to be left unset. */
const UNSET = "__unset__";

function ChoiceField({ input, value, error, onChange }: ControlProps) {
  const { choices = [], required } = input;
  const pick = useCallback((next: string) => onChange(next === UNSET ? "" : next), [onChange]);
  const control = useCallback(
    (attributes: object): ReactNode => (
      <Select value={value} onValueChange={pick}>
        <SelectTrigger {...attributes}>
          <SelectValue placeholder="Choose one" />
        </SelectTrigger>
        <SelectContent>
          {required ? null : <SelectItem value={UNSET}>Not set</SelectItem>}
          {choices.map((choice) => (
            <SelectItem key={String(choice)} value={String(choice)}>
              {String(choice)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    ),
    [value, pick, required, choices],
  );
  return <FormField {...fieldFrame(input, error)}>{control}</FormField>;
}

function PromptField({
  error,
  onChange,
}: {
  error: string | undefined;
  onChange: (value: string) => void;
}) {
  return (
    <FormField
      id="run-prompt"
      label="Prompt"
      name="prompt"
      kind="multiline"
      {...(error === undefined ? {} : { error })}
      onChange={onChange}
    />
  );
}
