import { useCallback } from "react";
import { FormField } from "../components/app/form-field.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.js";
import type { AlertConnection } from "./dashboard.js";
import type { AlertDestination } from "./destination.js";

export type DestinationType = AlertDestination["type"];

/** What the form holds while it is being filled in; only a complete draft is a destination. */
export interface DestinationDraft {
  type: DestinationType;
  connectionId: string;
  channelId: string;
  url: string;
}

export function destinationDraft(destination: AlertDestination | null): DestinationDraft {
  const empty = { connectionId: "", channelId: "", url: "" };
  if (destination === null) return { type: "webhook", ...empty };
  return { ...empty, ...destination };
}

export function draftDestination(draft: DestinationDraft): AlertDestination {
  return draft.type === "webhook"
    ? { type: "webhook", url: draft.url.trim() }
    : { type: draft.type, connectionId: draft.connectionId, channelId: draft.channelId.trim() };
}

const TYPES = [
  { value: "slack", label: "Slack channel" },
  { value: "discord", label: "Discord channel" },
  { value: "webhook", label: "Webhook" },
] as const;

const PROVIDER_NAMES = { slack: "Slack", discord: "Discord" } as const;

interface FieldsProps {
  id: string;
  draft: DestinationDraft;
  connections: readonly AlertConnection[];
  onChange: (draft: DestinationDraft) => void;
  disabled?: boolean;
}

export function DestinationFields(props: FieldsProps) {
  return (
    <>
      <TypeField {...props} />
      {props.draft.type === "webhook" ? (
        <WebhookField {...props} />
      ) : (
        <ChannelFields {...props} type={props.draft.type} />
      )}
    </>
  );
}

function TypeField({ id, draft, onChange, disabled = false }: FieldsProps) {
  const setType = useCallback(
    (value: string) => {
      const type = TYPES.find((candidate) => candidate.value === value)?.value;
      if (type !== undefined) onChange({ ...draft, type, connectionId: "", channelId: "" });
    },
    [draft, onChange],
  );
  return (
    <FormField id={`${id}-type`} label="Send to" disabled={disabled}>
      {(control) => (
        <Select value={draft.type} onValueChange={setType}>
          <SelectTrigger {...control}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TYPES.map((type) => (
              <SelectItem key={type.value} value={type.value}>
                {type.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </FormField>
  );
}

function WebhookField({ id, draft, onChange, disabled = false }: FieldsProps) {
  const setUrl = useCallback((url: string) => onChange({ ...draft, url }), [draft, onChange]);
  return (
    <FormField
      id={`${id}-url`}
      label="Webhook address"
      description="Hub posts JSON here. Slack and Discord incoming webhooks work as they are."
      name="url"
      kind="text"
      inputMode="url"
      placeholder="https://"
      value={draft.url}
      onChange={setUrl}
      required
      disabled={disabled}
    />
  );
}

function ChannelFields({
  id,
  type,
  draft,
  connections,
  onChange,
  disabled = false,
}: FieldsProps & { type: "slack" | "discord" }) {
  const setConnection = useCallback(
    (connectionId: string) => onChange({ ...draft, connectionId }),
    [draft, onChange],
  );
  const setChannel = useCallback(
    (channelId: string) => onChange({ ...draft, channelId }),
    [draft, onChange],
  );
  const choices = connections.filter((connection) => connection.type === type);
  return (
    <>
      <FormField
        id={`${id}-connection`}
        label="Connection"
        disabled={disabled}
        {...(choices.length === 0 ? { error: `Connect ${PROVIDER_NAMES[type]} first.` } : {})}
      >
        {(control) => (
          <Select value={draft.connectionId} onValueChange={setConnection} required>
            <SelectTrigger {...control}>
              <SelectValue placeholder="Choose a connection" />
            </SelectTrigger>
            <SelectContent>
              {choices.map((connection) => (
                <SelectItem key={connection.id} value={connection.id}>
                  {connection.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </FormField>
      <FormField
        id={`${id}-channel`}
        label="Channel ID"
        description={
          type === "slack"
            ? "At the foot of the channel's details. Invite the Hub app to the channel."
            : "Turn on Developer Mode in Discord, then copy the channel ID."
        }
        name="channelId"
        kind="text"
        value={draft.channelId}
        onChange={setChannel}
        required
        disabled={disabled}
      />
    </>
  );
}
