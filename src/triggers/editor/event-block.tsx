import { useCallback, useState } from "react";
import { Combobox, type ComboboxOption } from "../../components/app/combobox.js";
import { WarningAlert } from "../../components/app/failure-alert.js";
import { FormActions } from "../../components/app/form-actions.js";
import { FormField, type FieldControl } from "../../components/app/form-field.js";
import { Button } from "../../components/ui/button.js";
import { ProviderGlyph } from "../../connections/provider-glyph.js";
import {
  addableEvents,
  changeTriggerEvent,
  droppedTriggerRules,
  needsActorFilter,
  sharedYamlField,
  type TriggerFormValue,
} from "../configuration/editor.js";
import {
  eventErrors,
  eventViews,
  removeEvent,
  withEventView,
} from "../configuration/editor-event-list.js";
import { EDITOR_EVENTS, eventDefinition, parseEditorEvent } from "../configuration/events.js";
import { TriggerFilterSchema } from "../configuration/schema.js";
import { EventFields } from "../event-fields.js";
import type { TriggerSnapshot } from "../functions.js";
import { fieldError, type TriggerFieldProps } from "../step-form-model.js";
import { TriggerAudienceFields } from "./access-card.js";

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

export type EventBlockProps = TriggerFieldProps & {
  index: number;
  splitAudience: boolean;
  connections: TriggerSnapshot["connections"];
  organizationSlug: string;
  discoverChoices: boolean;
};

/** One event: what it is and what narrows it. */
export function EventBlock({
  form,
  index,
  errors,
  splitAudience,
  onChange,
  ...eventScope
}: EventBlockProps) {
  const views = eventViews(form);
  const view = views[index] ?? form;
  const own = eventErrors(errors, index);
  const idPrefix = index === 0 ? "trigger" : `trigger-${String(index + 1)}`;
  const change = useCallback(
    (next: TriggerFormValue) => onChange(withEventView(form, index, next)),
    [form, index, onChange],
  );
  return (
    <div
      role="group"
      aria-label={`Event ${String(index + 1)}`}
      className={index === 0 ? "grid gap-4" : "grid gap-4 border-t border-border pt-4"}
    >
      <EventChoice
        view={view}
        errors={own}
        index={index}
        idPrefix={idPrefix}
        events={views.length > 1 ? [view.event, ...addableEvents(form)] : EDITOR_EVENTS}
        connections={eventScope.connections}
        onChange={change}
      />
      <TriggerAdvancedFilters form={view} />
      <EventFields
        {...eventScope}
        value={view}
        errors={own}
        onChange={change}
        idPrefix={idPrefix}
      />
      {splitAudience && needsActorFilter(view) ? (
        <TriggerAudienceFields form={view} errors={own} onChange={change} idPrefix={idPrefix} />
      ) : null}
      {views.length > 1 ? <RemoveEvent form={form} index={index} onChange={onChange} /> : null}
    </div>
  );
}

function RemoveEvent({
  form,
  index,
  onChange,
}: Pick<EventBlockProps, "form" | "index" | "onChange">) {
  const remove = useCallback(() => onChange(removeEvent(form, index)), [form, index, onChange]);
  return (
    <div>
      <Button type="button" variant="ghost" size="sm" onClick={remove}>
        Remove event {index + 1}
      </Button>
    </div>
  );
}

/** A change of type which would drop rules waits to be confirmed. */
function useProposedEvent(
  view: TriggerFormValue,
  idPrefix: string,
  onChange: (view: TriggerFormValue) => void,
) {
  const [pendingEvent, setPendingEvent] = useState<TriggerFormValue["event"]>();
  const proposedEvent =
    pendingEvent === undefined ? undefined : changeTriggerEvent(view, pendingEvent);
  const selectEvent = useCallback(
    (event: TriggerFormValue["event"]) => {
      const next = changeTriggerEvent(view, event);
      const drops = droppedTriggerRules(view, next).length > 0;
      setPendingEvent(drops ? event : undefined);
      if (!drops) onChange(next);
    },
    [view, onChange],
  );
  const closePreview = useCallback(() => {
    setPendingEvent(undefined);
    document.getElementById(`${idPrefix}-event`)?.focus();
  }, [idPrefix]);
  return { proposedEvent, selectEvent, closePreview };
}

/** The event's type, with a preview of what changing it would drop. */
function EventChoice({
  view,
  errors,
  index,
  idPrefix,
  events,
  connections,
  onChange,
}: {
  view: TriggerFormValue;
  errors: TriggerFieldProps["errors"];
  index: number;
  idPrefix: string;
  /** What this block's event may be changed to. */
  events: readonly TriggerFormValue["event"][];
  connections: TriggerSnapshot["connections"];
  onChange: (view: TriggerFormValue) => void;
}) {
  const { proposedEvent, selectEvent, closePreview } = useProposedEvent(view, idPrefix, onChange);
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <EventTypeField
          view={view}
          events={events}
          id={`${idPrefix}-event`}
          label={index === 0 ? "When this happens" : "Or when this happens"}
          onSelect={selectEvent}
        />
        {index === 0 ? (
          <ConnectionField
            form={view}
            errors={errors}
            connections={connections}
            onChange={onChange}
          />
        ) : null}
      </div>
      {proposedEvent === undefined ? null : (
        <TriggerEventPreview
          proposedEvent={proposedEvent}
          droppedRules={droppedTriggerRules(view, proposedEvent)}
          closePreview={closePreview}
          onChange={onChange}
        />
      )}
    </>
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

function EventTypeField({
  view,
  events,
  id,
  label,
  onSelect,
}: {
  view: TriggerFormValue;
  events: readonly TriggerFormValue["event"][];
  id: string;
  label: string;
  onSelect: (event: TriggerFormValue["event"]) => void;
}) {
  return (
    <FormField id={id} label={label} {...sharedYamlField(view, "event")}>
      {(control) => (
        <Combobox
          {...control}
          value={view.event}
          options={EVENT_OPTIONS.filter((option) => events.some((event) => event === option.value))}
          placeholder="Select an event"
          empty="No events found."
          onChange={(option) => onSelect(parseEditorEvent(option.value))}
        />
      )}
    </FormField>
  );
}

/** One connection receives every event. */
function ConnectionField({
  form,
  errors,
  onChange,
  connections,
}: TriggerFieldProps & { connections: TriggerSnapshot["connections"] }) {
  const { provider, origin } = eventDefinition(form.event);
  const pick = useCallback(
    (option: ComboboxOption) => onChange({ ...form, connection: option.value }),
    [form, onChange],
  );
  const combobox = useCallback(
    (control: FieldControl) => (
      <Combobox
        {...control}
        required
        value={form.connection}
        options={connections
          .filter((connection) => connection.provider === provider)
          .map((connection) => ({ value: connection.slug, label: connection.label }))}
        placeholder="Select a connection"
        empty="No connections found."
        onChange={pick}
      />
    ),
    [form.connection, connections, provider, pick],
  );
  if (origin === "hub") return null;
  return (
    <FormField
      id="trigger-connection"
      label="Connection"
      description="The organization connection that receives the event."
      required
      {...sharedYamlField(form, "connection")}
      {...fieldError(errors, "connection")}
    >
      {combobox}
    </FormField>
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
  const change = useCallback(() => {
    closePreview();
    onChange(proposedEvent);
  }, [closePreview, onChange, proposedEvent]);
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
        <Button type="button" variant="outline" onClick={change}>
          Change event
        </Button>
      </FormActions>
    </>
  );
}
