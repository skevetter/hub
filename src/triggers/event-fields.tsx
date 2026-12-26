/* oxlint-disable eslint-plugin-react-perf/jsx-no-new-function-as-prop -- event controls bind their own configuration */
import type { ReactNode } from "react";
import { CheckboxField } from "../components/app/checkbox-field.js";
import { Disclosure } from "../components/app/disclosure.js";
import { FormField } from "../components/app/form-field.js";
import {
  eventDefinition,
  type QualifierDefinition,
  type QualifierKey,
} from "./configuration/events.js";
import {
  sharedYamlField,
  type TriggerFieldErrors,
  type TriggerFormValue,
} from "./configuration/editor.js";
import { ScheduleFields } from "./schedule/fields.js";
import type { TriggerSnapshot } from "./functions.js";
import { SlackPickers } from "./slack/pickers.js";
import { useFlaggedOpen } from "./step-form-model.js";

/** Source-specific controls live behind the event form boundary. */
export function EventFields({
  value,
  errors,
  onChange,
  connections,
  organizationSlug,
  discoverChoices,
}: {
  value: TriggerFormValue;
  errors: TriggerFieldErrors;
  onChange: (value: TriggerFormValue) => void;
  connections: TriggerSnapshot["connections"];
  organizationSlug: string;
  discoverChoices: boolean;
}) {
  const sharedRecurrence = sharedYamlField(value, "recurrence");
  const connection = connections.find(
    (item) => item.provider === "slack" && item.slug === value.connection,
  );
  const pickersEnabled =
    !sharedYamlField(value, "qualifiers.workspace").disabled ||
    !sharedYamlField(value, "qualifiers.channels").disabled;
  return (
    <>
      {value.event === "schedule.tick" ? (
        <fieldset disabled={sharedRecurrence.disabled} className="grid min-w-0 gap-4">
          {sharedRecurrence.description === undefined ? null : (
            <p className="text-sm text-muted-foreground">{sharedRecurrence.description}</p>
          )}
          <ScheduleFields
            event={value.event}
            value={value.recurrence}
            error={errors.recurrence}
            onChange={(recurrence) => onChange({ ...value, recurrence })}
          />
        </fieldset>
      ) : null}
      <QualifierFields value={value} errors={errors} onChange={onChange} filters={false} />
      <EventFilters key={value.event} value={value} errors={errors} onChange={onChange}>
        {value.event === "slack.mention" && discoverChoices ? (
          <SlackPickers
            key={`${organizationSlug}:${connection?.id}:${pickersEnabled}`}
            organizationSlug={organizationSlug}
            connection={connection}
            value={value}
            onChange={onChange}
          />
        ) : null}
      </EventFilters>
    </>
  );
}

/** Settings which change how a run behaves, not which events start one. */
const RUN_SETTINGS: ReadonlySet<QualifierKey> = new Set([
  "max_consecutive_failures",
  "include_failed_logs",
  "report_on_failure",
]);

function isFilter({ key, required }: QualifierDefinition) {
  return !required && !RUN_SETTINGS.has(key);
}

function qualifiersOf(event: TriggerFormValue["event"], filters: boolean) {
  return eventDefinition(event).qualifiers.filter((item) => isFilter(item) === filters);
}

/** The optional filters, out of the way until one of them is wanted. */
function EventFilters({
  value,
  errors,
  onChange,
  children,
}: {
  value: TriggerFormValue;
  errors: TriggerFieldErrors;
  onChange: (value: TriggerFormValue) => void;
  children: ReactNode;
}) {
  const filters = qualifiersOf(value.event, true);
  const set = filters.filter(({ key }) => (value.qualifiers[key] ?? "").trim() !== "").length;
  const flagged = filters.some(({ key }) => errors[`qualifiers.${key}`] !== undefined);
  const [open, setOpen] = useFlaggedOpen(flagged, set > 0);
  if (filters.length === 0) return null;
  return (
    <Disclosure
      id="trigger-event-filters"
      open={open}
      onOpenChange={setOpen}
      title={set === 0 ? "Narrow which events" : `Narrow which events (${String(set)} set)`}
      description="Optional. Empty matches every event."
    >
      <div className="grid gap-4">
        <QualifierFields value={value} errors={errors} onChange={onChange} filters />
        {children}
      </div>
    </Disclosure>
  );
}

function QualifierFields({
  value,
  errors,
  onChange,
  filters,
}: {
  value: TriggerFormValue;
  errors: TriggerFieldErrors;
  onChange: (value: TriggerFormValue) => void;
  /** The optional filters, or everything which is not one. */
  filters: boolean;
}) {
  const qualifiers = qualifiersOf(value.event, filters);
  const updateQualifier = (key: QualifierKey, next: string) =>
    onChange({ ...value, qualifiers: { ...value.qualifiers, [key]: next } });
  if (qualifiers.length === 0) return null;
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {qualifiers.map((qualifier) => {
        const error = errors[`qualifiers.${qualifier.key}`];
        const draft = value.qualifiers[qualifier.key] ?? "";
        if (qualifier.kind === "flag") {
          return (
            <CheckboxField
              key={qualifier.key}
              id={`trigger-qualifier-${qualifier.key}`}
              label={qualifier.label}
              description={qualifier.description}
              checked={draft === "true"}
              onChange={(checked) => updateQualifier(qualifier.key, checked ? "true" : "")}
              {...sharedYamlField(value, `qualifiers.${qualifier.key}`)}
            />
          );
        }
        return (
          <FormField
            key={qualifier.key}
            id={`trigger-qualifier-${qualifier.key}`}
            name={qualifier.key}
            label={qualifier.label}
            description={
              qualifier.kind === "list"
                ? `${qualifier.description} Enter one per line.`
                : qualifier.description
            }
            kind={
              qualifier.kind !== "list" && qualifier.kind !== "inputs" && !draft.includes("\n")
                ? "text"
                : "multiline"
            }
            value={draft}
            onChange={(next) => updateQualifier(qualifier.key, next)}
            required={qualifier.required}
            {...sharedYamlField(value, `qualifiers.${qualifier.key}`)}
            {...(error === undefined ? {} : { error })}
          />
        );
      })}
    </div>
  );
}
