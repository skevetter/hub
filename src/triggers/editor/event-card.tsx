import { useState } from "react";
import { EditorPart } from "../editor-part.js";
import { Combobox, type ComboboxOption } from "../../components/app/combobox.js";
import { CheckboxField } from "../../components/app/checkbox-field.js";
import { WarningAlert } from "../../components/app/failure-alert.js";
import { FormActions } from "../../components/app/form-actions.js";
import { FormField } from "../../components/app/form-field.js";
import { Button } from "../../components/ui/button.js";
import { ProviderGlyph } from "../../connections/provider-glyph.js";
import {
  changeTriggerEvent,
  droppedTriggerRules,
  sharedYamlField,
  type TriggerFormValue,
} from "../configuration/editor.js";
import { fieldError, type TriggerFieldProps } from "../step-form-model.js";
import type { TriggerSnapshot } from "../functions.js";
import { EventFields } from "../event-fields.js";
import { hasProgressDestination } from "../progress-events.js";
import { TriggerFilterSchema } from "../configuration/schema.js";
import {
  EDITOR_EVENTS,
  eventDefinition,
  hasReplyDestination,
  parseEditorEvent,
} from "../configuration/events.js";

const EVENT_OPTIONS: readonly ComboboxOption[] = EDITOR_EVENTS.map((value) => {
  const { label, provider } = eventDefinition(value);
  return {
    value,
    label,
    detail: value,
    keywords: [label, value],
    icon: <ProviderGlyph provider={provider} />,
  };
});

export function ProgressMessageField({
  event,
  checked,
  hubEnabled,
  disabled,
  description: sharedDescription,
  onChange,
}: {
  event: TriggerFormValue["event"];
  checked: boolean;
  hubEnabled: boolean;
  disabled?: boolean;
  description?: string;
  onChange: (checked: boolean) => void;
}) {
  if (!hasProgressDestination(event)) return null;
  const description =
    "Anyone who can see the source can read the message. It shows only run status, counts, and durations and never includes agent output.";
  return (
    <CheckboxField
      id="trigger-progress-message"
      label="Post live progress at the source"
      description={
        sharedDescription ??
        (hubEnabled ? description : `${description} This Hub has progress messages turned off.`)
      }
      {...(disabled === undefined ? {} : { disabled })}
      checked={checked}
      onChange={onChange}
    />
  );
}

type TriggerEventCardProps = TriggerFieldProps & {
  connections: TriggerSnapshot["connections"];
  organizationSlug: string;
  discoverChoices: boolean;
  progressMessagesEnabled: boolean;
};

export function TriggerEventCard({
  form,
  errors,
  progressMessagesEnabled,
  onChange,
  ...eventScope
}: TriggerEventCardProps) {
  const [pendingEvent, setPendingEvent] = useState<TriggerFormValue["event"]>();
  const proposedEvent =
    pendingEvent === undefined ? undefined : changeTriggerEvent(form, pendingEvent);
  const droppedRules = proposedEvent === undefined ? [] : droppedTriggerRules(form, proposedEvent);
  const selectEvent = (event: TriggerFormValue["event"]) => {
    const next = changeTriggerEvent(form, event);
    if (droppedTriggerRules(form, next).length === 0) {
      setPendingEvent(undefined);
      onChange(next);
    } else {
      setPendingEvent(event);
    }
  };
  const closePreview = () => {
    setPendingEvent(undefined);
    document.getElementById("trigger-event")?.focus();
  };
  return (
    <EditorPart title={EDITOR_STEPS.event.title}>
      <TriggerEventSelector
        form={form}
        errors={errors}
        connections={eventScope.connections}
        onChange={onChange}
        selectEvent={selectEvent}
      />
      {proposedEvent === undefined ? null : (
        <TriggerEventPreview
          proposedEvent={proposedEvent}
          droppedRules={droppedRules}
          closePreview={closePreview}
          onChange={onChange}
        />
      )}
      <TriggerAdvancedFilters form={form} />
      <EventFields value={form} errors={errors} onChange={onChange} {...eventScope} />
      <ProgressMessageField
        event={form.event}
        checked={form.progressMessage === true}
        hubEnabled={progressMessagesEnabled}
        {...sharedYamlField(form, "progressMessage")}
        onChange={(progressMessage) => onChange({ ...form, progressMessage })}
      />
      <TriggerReplyField form={form} errors={errors} onChange={onChange} />
    </EditorPart>
  );
}

function TriggerAdvancedFilters({ form }: { form: TriggerFormValue }) {
  const advancedFilters = (form.advancedFilters ?? []).filter((key) =>
    Object.hasOwn(TriggerFilterSchema.shape, key),
  );
  return advancedFilters.length === 0 ? null : (
    <WarningAlert title="Advanced filters">
      <p>Open YAML to edit these filters. Form edits preserve them.</p>
      <ul className="list-disc pl-4">
        {advancedFilters.map((key) => (
          <li key={key}>{key}</li>
        ))}
      </ul>
    </WarningAlert>
  );
}

function TriggerEventSelector({
  form,
  errors,
  onChange,
  connections,
  selectEvent,
}: TriggerFieldProps & {
  connections: TriggerSnapshot["connections"];
  selectEvent: (event: TriggerFormValue["event"]) => void;
}) {
  const { provider, origin } = eventDefinition(form.event);
  const connectionOptions = connections
    .filter((connection) => connection.provider === provider)
    .map((connection) => ({ value: connection.slug, label: connection.label }));
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <FormField id="trigger-event" label="When this happens" {...sharedYamlField(form, "event")}>
        {(control) => (
          <Combobox
            {...control}
            value={form.event}
            options={EVENT_OPTIONS}
            placeholder="Select an event"
            empty="No events found."
            onChange={(option) => selectEvent(parseEditorEvent(option.value))}
          />
        )}
      </FormField>
      {origin === "hub" ? null : (
        <FormField
          id="trigger-connection"
          label="Connection"
          description="The organization connection that receives the event."
          required
          {...sharedYamlField(form, "connection")}
          {...fieldError(errors, "connection")}
        >
          {(control) => (
            <Combobox
              {...control}
              required
              value={form.connection}
              options={connectionOptions}
              placeholder="Select a connection"
              empty="No connections found."
              onChange={(option) => onChange({ ...form, connection: option.value })}
            />
          )}
        </FormField>
      )}
    </div>
  );
}

function TriggerEventPreview({
  proposedEvent,
  droppedRules,
  closePreview,
  onChange,
}: {
  proposedEvent: TriggerFormValue;
  droppedRules: ReturnType<typeof droppedTriggerRules>;
  closePreview: () => void;
  onChange: TriggerFieldProps["onChange"];
}) {
  return (
    <>
      <WarningAlert title={`Switch to ${eventDefinition(proposedEvent.event).label}?`}>
        <p>Changing the event removes these rules from the draft.</p>
        <ul className="list-disc pl-4">
          {droppedRules.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
      </WarningAlert>
      <FormActions>
        <Button type="button" variant="ghost" onClick={closePreview}>
          Keep current event
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            closePreview();
            onChange(proposedEvent);
          }}
        >
          Change event
        </Button>
      </FormActions>
    </>
  );
}

function TriggerReplyField({ form, errors, onChange }: TriggerFieldProps) {
  return hasReplyDestination(form.event) ? (
    <CheckboxField
      id="trigger-reply-message"
      label="Post the agent's reply"
      description={
        errors.replyMessage ??
        "After a successful run, the Paseo app posts the final answer on the source Linear issue."
      }
      checked={form.replyMessage === true}
      {...sharedYamlField(form, "replyMessage")}
      onChange={(replyMessage) => onChange({ ...form, replyMessage })}
    />
  ) : null;
}

/**
 * The four decisions a trigger is made of, named once. The form renders them as steps and the
 * skeleton stands in for them, so a reader waiting for a snapshot already sees the shape of the
 * trigger they are about to fill in.
 */
export const EDITOR_STEPS = {
  event: {
    title: "The event",
  },
  access: {
    title: "Who can invoke it",
  },
  target: {
    title: "Where it runs",
  },
  agent: {
    title: "What runs there",
  },
} as const;
