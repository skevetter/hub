import { useCallback } from "react";
import { EditorPart } from "../editor-part.js";
import { WarningAlert } from "../../components/app/failure-alert.js";
import { FormField } from "../../components/app/form-field.js";
import { SegmentedControl, type SegmentedOption } from "../../components/app/segmented-control.js";
import {
  isManualNoCallers,
  sharedYamlField,
  type TriggerFormValue,
} from "../configuration/editor.js";
import { hasScriptStep } from "../configuration/editor-steps.js";
import {
  audienceViews,
  eventErrors,
  withSharedAudience,
} from "../configuration/editor-event-list.js";
import { fieldError, type TriggerFieldProps } from "../step-form-model.js";
import { eventDefinition } from "../configuration/events.js";
import { EDITOR_STEPS } from "./event-card.js";

/** One audience for every event which has one. Events whose audiences differ hold their own. */
export function SharedAccessCard({ form, errors, onChange }: TriggerFieldProps) {
  const share = useCallback(
    (view: TriggerFormValue) => onChange(withSharedAudience(form, view)),
    [form, onChange],
  );
  const [first] = audienceViews(form);
  if (first === undefined) return null;
  return (
    <AccessCard form={first.view} errors={eventErrors(errors, first.index)} onChange={share} />
  );
}

function AccessCard({ form, errors, onChange }: TriggerFieldProps) {
  const script = hasScriptStep(form);
  const { audience } = eventDefinition(form.event);
  const noCallers = isManualNoCallers(form);
  let description: string | undefined;
  if (script) description = SCRIPT_ACCESS_DESCRIPTION;
  else if (audience === "optional")
    description = "Restrict which Linear users can start the run, or leave the list empty.";
  return (
    <EditorPart title={EDITOR_STEPS.access.title} {...descriptionProp(description)}>
      {noCallers ? (
        <WarningAlert title="Nobody can run this trigger">
          <p>The caller list is empty.</p>
        </WarningAlert>
      ) : null}
      <TriggerAudienceFields form={form} errors={errors} onChange={onChange} />
    </EditorPart>
  );
}

export function TriggerAudienceFields({
  form,
  errors,
  onChange,
  idPrefix = "trigger",
}: TriggerFieldProps & { idPrefix?: string }) {
  const script = hasScriptStep(form);
  const { audience } = eventDefinition(form.event);
  const chooseAudience = !script && audience === "wildcard";
  const everyone = chooseAudience && form.allowedUsers.trim() === "*";
  const noCallers = isManualNoCallers(form);
  const sharedAudience = sharedYamlField(form, "allowedUsers");
  const caller = callerCopy(form.event);
  return (
    <div className="grid min-w-0 gap-4 sm:grid-cols-2 [&>*]:min-w-0">
      {chooseAudience ? (
        <FormField
          id={`${idPrefix}-audience`}
          label="Audience"
          {...(everyone ? sharedAudience : {})}
        >
          {() => (
            <SegmentedControl
              label="Audience"
              value={everyone ? "everyone" : "specific"}
              options={sharedAudience.disabled ? SHARED_AUDIENCE_OPTIONS : AUDIENCE_OPTIONS}
              onChange={(value) =>
                onChange({
                  ...form,
                  allowedUsers: value === "everyone" ? "*" : "",
                  manualNoCallers: false,
                })
              }
            />
          )}
        </FormField>
      ) : null}
      {everyone ? null : (
        <FormField
          id={`${idPrefix}-allowed-users`}
          label={caller.label}
          description={caller.description}
          kind="text"
          name="allowedUsers"
          value={form.allowedUsers}
          onChange={(value) => onChange({ ...form, allowedUsers: value, manualNoCallers: false })}
          required={!noCallers && (script || audience !== "optional")}
          {...sharedAudience}
          {...fieldError(errors, "allowedUsers")}
        />
      )}
    </div>
  );
}

/** What each provider matches a caller against, so the field asks for that. */
function callerCopy(event: TriggerFormValue["event"]) {
  if (event === "manual.run") {
    return {
      label: "Caller names",
      description:
        "Comma-separated caller names. Use the actor bound to each webhook key or supplied by a manual caller.",
    };
  }
  if (eventDefinition(event).provider === "github") {
    return {
      label: "GitHub usernames",
      description: "Comma-separated usernames without @, spelled as on GitHub.",
    };
  }
  return {
    label: "User IDs",
    description: "Comma-separated provider user IDs.",
  };
}

const AUDIENCE_OPTIONS: readonly SegmentedOption[] = [
  { value: "everyone", label: "Everyone" },
  { value: "specific", label: "Specific people" },
];

const SHARED_AUDIENCE_OPTIONS = AUDIENCE_OPTIONS.map(({ value, label }) => ({
  value,
  label,
  disabled: true,
}));

const SCRIPT_ACCESS_DESCRIPTION = "A script runs code on your host, so name who may start it.";

export function descriptionProp(description: string | undefined) {
  return description === undefined ? {} : { description };
}
