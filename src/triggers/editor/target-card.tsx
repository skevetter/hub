import { EditorPart } from "../editor-part.js";
import { Link } from "@tanstack/react-router";
import { Combobox, type ComboboxOption } from "../../components/app/combobox.js";
import { Disclosure } from "../../components/app/disclosure.js";
import { FormField } from "../../components/app/form-field.js";
import { Button } from "../../components/ui/button.js";
import { sharedYamlField, type TriggerFormValue } from "../configuration/editor.js";
import { MAX_TARGET_DAEMONS } from "../configuration/schema.js";
import { RunLimitField } from "../steps-section.js";
import { StepLimitFields } from "../step-fields.js";
import {
  fieldError,
  stepFieldKey,
  useFlaggedOpen,
  type TriggerFieldProps,
} from "../step-form-model.js";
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
}: Omit<TriggerFormProps, "triggerId" | "yaml"> & {
  selected: boolean;
  listed: boolean;
}) {
  const daemonOptions = snapshot.daemons.map((daemon) => ({
    value: daemon.slug,
    label: daemon.slug,
    detail: daemon.presence,
  }));
  const noDaemons = snapshot.daemons.length === 0;
  return (
    <EditorPart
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
            <FallbackDaemonFields
              form={form}
              errors={errors}
              onChange={onChange}
              daemonOptions={daemonOptions}
            />
          ) : null}
          {selected ? (
            <TargetRuntimeFields form={form} errors={errors} onChange={onChange} />
          ) : null}
          {selected && !listed ? (
            <TimeLimits form={form} errors={errors} onChange={onChange} />
          ) : null}
          {selected ? <RunLimitField form={form} errors={errors} onChange={onChange} /> : null}
        </>
      )}
    </EditorPart>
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
              ...withFallbacks(
                form,
                (form.fallbackDaemons ?? []).filter((name) => name !== option.value),
              ),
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

/** The form with these fallbacks; none leaves the key out, as for a single daemon. */
function withFallbacks(form: TriggerFormValue, fallbackDaemons: string[]): TriggerFormValue {
  const { fallbackDaemons: _previous, ...rest } = form;
  return fallbackDaemons.length === 0 ? rest : { ...rest, fallbackDaemons };
}

/** The daemons tried, in order, when the ones above cannot take work. */
function FallbackDaemonFields({
  form,
  errors,
  onChange,
  daemonOptions,
}: TriggerFieldProps & { daemonOptions: ComboboxOption[] }) {
  const fallbacks = form.fallbackDaemons ?? [];
  const chosen = [form.daemon, ...fallbacks];
  const shared = sharedYamlField(form, "daemon");
  const canAdd =
    shared.disabled !== true &&
    chosen.length < MAX_TARGET_DAEMONS &&
    !fallbacks.includes("") &&
    daemonOptions.some(({ value }) => !chosen.includes(value));
  const set = (next: string[]) => onChange(withFallbacks(form, next));
  // A row is its place in the order, so it keeps its identity when its daemon changes.
  const rows = fallbacks.map((fallback, place) => ({
    fallback,
    position: place + 1,
  }));
  return (
    <>
      {rows.map(({ fallback, position }) => (
        <FallbackDaemonRow
          key={position}
          position={position}
          value={fallback}
          options={daemonOptions.filter(
            ({ value }) => value === fallback || !chosen.includes(value),
          )}
          shared={shared}
          error={position === rows.length ? fieldError(errors, "fallbackDaemons") : {}}
          onSelect={(name) =>
            set(fallbacks.map((current, place) => (place + 1 === position ? name : current)))
          }
          onRemove={() => set(fallbacks.filter((_, place) => place + 1 !== position))}
        />
      ))}
      {canAdd ? (
        <div>
          <Button type="button" variant="outline" size="sm" onClick={() => set([...fallbacks, ""])}>
            Add a fallback daemon
          </Button>
        </div>
      ) : null}
    </>
  );
}

function FallbackDaemonRow({
  position,
  value,
  options,
  shared,
  error,
  onSelect,
  onRemove,
}: {
  position: number;
  value: string;
  options: ComboboxOption[];
  shared: ReturnType<typeof sharedYamlField>;
  error: ReturnType<typeof fieldError>;
  onSelect: (name: string) => void;
  onRemove: () => void;
}) {
  return (
    <div className="flex items-end gap-2">
      <div className="min-w-0 flex-1">
        <FormField
          id={`trigger-fallback-daemon-${position}`}
          label={`Fallback daemon ${position}`}
          {...shared}
          {...error}
        >
          {(control) => (
            <Combobox
              {...control}
              value={value}
              options={options}
              placeholder="Select a daemon"
              empty="No daemons found."
              onChange={(option) => onSelect(option.value)}
            />
          )}
        </FormField>
      </div>
      <Button
        type="button"
        variant="outline"
        disabled={shared.disabled === true}
        aria-label={`Remove fallback daemon ${position}`}
        onClick={onRemove}
      >
        Remove
      </Button>
    </div>
  );
}

const AGENT_CWD_COPY =
  "Checkout path on the daemon, for example /home/you/repo. Agents are read from it.";

const SCRIPT_CWD_COPY =
  "Absolute path on the daemon's host, for example /home/you/repo. It must be an open project in Paseo.";

function TargetRuntimeFields({ form, errors, onChange }: TriggerFieldProps) {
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
    </div>
  );
}

/** A single step's deadlines. The defaults suit most runs, so they are stated and folded. */
function TimeLimits({ form, errors, onChange }: TriggerFieldProps) {
  const [step] = form.steps;
  const flagged =
    errors[stepFieldKey(0, "maxRuntime")] !== undefined ||
    errors[stepFieldKey(0, "idleTimeout")] !== undefined;
  const [open, setOpen] = useFlaggedOpen(flagged, false);
  if (step === undefined || (step.action === "wait" && step.waitKind === "delay")) return null;
  const idle = step.action === "prompt" ? `, or ${step.idleTimeout} idle` : "";
  return (
    <Disclosure
      id="trigger-time-limits"
      title="Time limits"
      description={`Stops after ${step.maxRuntime}${idle}.`}
      open={open}
      onOpenChange={setOpen}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <StepLimitFields form={form} errors={errors} onChange={onChange} index={0} />
      </div>
    </Disclosure>
  );
}

/** What the step says while the decision above it is still missing. */
const NO_DAEMON_DESCRIPTION =
  "No daemon is connected to this organization yet, and a trigger runs on a daemon.";
