import { Plus } from "lucide-react";
import { useCallback, useState } from "react";
import { CheckboxField } from "../../components/app/checkbox-field.js";
import { Button } from "../../components/ui/button.js";
import { EditorPart } from "../editor-part.js";
import {
  addableEvents,
  addTriggerEvent,
  sharedYamlField,
  type TriggerFormValue,
} from "../configuration/editor.js";
import { audiencesAgree, eventViews } from "../configuration/editor-event-list.js";
import { hasReplyDestination } from "../configuration/events.js";
import { hasProgressDestination } from "../progress-events.js";
import type { TriggerSnapshot } from "../functions.js";
import type { TriggerFieldProps } from "../step-form-model.js";
import { EventBlock } from "./event-block.js";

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
  splitAudience: boolean;
};

export function TriggerEventCard({
  form,
  errors,
  progressMessagesEnabled,
  splitAudience,
  onChange,
  ...eventScope
}: TriggerEventCardProps) {
  const views = eventViews(form);
  const post = useCallback(
    (progressMessage: boolean) => onChange({ ...form, progressMessage }),
    [form, onChange],
  );
  return (
    <EditorPart title={EDITOR_STEPS.event.title}>
      {views.map((_, index) => (
        <EventBlock
          key={blockKey(index)}
          {...eventScope}
          form={form}
          index={index}
          errors={errors}
          splitAudience={splitAudience}
          onChange={onChange}
        />
      ))}
      <AddEvent form={form} onChange={onChange} />
      {views.every(({ event }) => hasProgressDestination(event)) ? (
        <ProgressMessageField
          event={form.event}
          checked={form.progressMessage === true}
          hubEnabled={progressMessagesEnabled}
          {...sharedYamlField(form, "progressMessage")}
          onChange={post}
        />
      ) : null}
      <TriggerReplyField form={form} errors={errors} onChange={onChange} />
    </EditorPart>
  );
}

/** Events are told apart by position: a block keeps its place when its type changes. */
function blockKey(position: number): string {
  return `event-${String(position)}`;
}

function AddEvent({ form, onChange }: Pick<TriggerFieldProps, "form" | "onChange">) {
  const add = useCallback(() => onChange(addTriggerEvent(form)), [form, onChange]);
  if (addableEvents(form).length === 0) return null;
  return (
    <div>
      <Button type="button" variant="outline" onClick={add}>
        <Plus aria-hidden="true" /> Add event
      </Button>
    </div>
  );
}

/**
 * Whether each event names its own audience. It stays so once they have differed, so that typing
 * one into agreement does not move the field away from the reader.
 */
export function useSplitAudience(form: TriggerFormValue): boolean {
  const [differed, setDiffered] = useState(false);
  const several = form.otherEvents !== undefined;
  const differ = several && !audiencesAgree(form);
  if (differed !== (several && (differed || differ))) setDiffered(!differed);
  return several && (differed || differ);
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
