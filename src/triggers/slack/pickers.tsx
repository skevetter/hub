import { useQuery } from "@tanstack/react-query";
import { useCallback, useId, useMemo } from "react";
import { Combobox, type ComboboxOption } from "../../components/app/combobox.js";
import { FormField } from "../../components/app/form-field.js";
import { StatusLine } from "../../components/app/status-line.js";
import { sharedYamlField, type TriggerFormValue } from "../configuration/editor.js";
import { slackPickerChoices, type TriggerSnapshot } from "../functions.js";
import type { SlackPickerChoices } from "./picker-types.js";

type Connection = TriggerSnapshot["connections"][number];
type Choices = SlackPickerChoices | "loading" | "error";

function useChoices(organizationSlug: string, connectionId: string | undefined) {
  const instance = useId();
  const query = useQuery({
    queryKey: ["slack-picker", organizationSlug, connectionId, instance],
    enabled: connectionId !== undefined,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    queryFn: async () => {
      if (connectionId === undefined) return "error" as const;
      const result = await slackPickerChoices({ data: { organizationSlug, connectionId } });
      return result.status === "ok" ? (result.data ?? "error") : "error";
    },
  });
  return query.isError ? "error" : (query.data ?? "loading");
}

export function appendChannel(current: string, id: string) {
  const lines = current.split("\n");
  const existing = lines.findIndex((item) => item.trim() === id);
  if (existing !== -1) {
    // Saved filters compare channel IDs exactly, so padding around an ID would never match.
    return lines.map((item, index) => (index === existing ? id : item)).join("\n");
  }
  return current.trim() === "" ? id : `${current}${current.endsWith("\n") ? "" : "\n"}${id}`;
}

function availabilityStatus(choices: Choices): string {
  if (choices === "loading") return "Loading Slack choices...";
  if (choices === "error") return "Couldn't load Slack choices. Enter IDs manually.";
  if (choices.availability === "missing_scope")
    return "Slack hasn't granted access to list channels. Add channel is off. Paste the channel ID, or update the Slack connection's permissions.";
  if (choices.availability === "rate_limited")
    return "Slack is rate limited. Enter channel IDs manually.";
  if (choices.availability === "unauthorized")
    return "Slack rejected this connection. Enter channel IDs manually.";
  if (choices.availability === "unavailable")
    return "Slack choices are unavailable. Enter channel IDs manually.";
  return "";
}

export function choiceStatus(choices: Choices): string {
  const status = availabilityStatus(choices);
  if (typeof choices !== "object") return status;
  const partial = choices.partial
    ? "Showing part of this workspace. Paste a channel ID if you don't see it. "
    : "";
  if (status) return `${partial}${status}`;
  return `${partial}${listingStatus(choices)}`;
}

/** Add channel has nothing to offer when no channel was listed, so say so beside the cause. */
function listingStatus(choices: SlackPickerChoices): string {
  const { publicChannels, privateChannels, channels } = choices;
  if (publicChannels && privateChannels) {
    return channels.length === 0 ? "No channels found. Enter IDs manually." : "";
  }
  if (!publicChannels && !privateChannels) {
    return "Public and private channels cannot be listed, so Add channel is off. Enter IDs manually.";
  }
  const missing = publicChannels ? "Private" : "Public";
  const found = publicChannels ? "public" : "private";
  if (channels.length > 0) return `${missing} channels cannot be listed. Enter IDs manually.`;
  return `${missing} channels cannot be listed and no ${found} channels were found, so Add channel is off. Enter IDs manually.`;
}

export function channelPickerOptions(channels: SlackPickerChoices["channels"] | undefined) {
  return (channels ?? []).map((channel) => ({
    value: channel.id,
    label: channel.name,
    keywords: [channel.name],
    detail: channel.id,
  }));
}

function useOptions(choices: Choices) {
  const available = typeof choices === "object" ? choices : undefined;
  const workspace = available?.workspace;
  const channels = available?.channels;
  const workspaceOptions = useMemo(
    () => (workspace ? [{ value: workspace.id, label: workspace.name }] : []),
    [workspace],
  );
  const channelOptions = useMemo(() => channelPickerOptions(channels), [channels]);
  return { workspaceOptions, channelOptions };
}

export function SlackPickers({
  organizationSlug,
  connection,
  value,
  onChange,
}: {
  organizationSlug: string;
  connection: Connection | undefined;
  value: TriggerFormValue;
  onChange: (value: TriggerFormValue) => void;
}) {
  const workspaceDisabled = sharedYamlField(value, "qualifiers.workspace").disabled;
  const channelsDisabled = sharedYamlField(value, "qualifiers.channels").disabled;
  const enabled = !workspaceDisabled || !channelsDisabled;
  const choices = useChoices(organizationSlug, enabled ? connection?.id : undefined);
  const { workspaceOptions, channelOptions } = useOptions(choices);
  const chooseWorkspace = useCallback(
    (option: ComboboxOption) =>
      onChange({ ...value, qualifiers: { ...value.qualifiers, workspace: option.value } }),
    [onChange, value],
  );
  const chooseChannel = useCallback(
    (option: ComboboxOption) =>
      onChange({
        ...value,
        qualifiers: {
          ...value.qualifiers,
          channels: appendChannel(value.qualifiers.channels ?? "", option.value),
        },
      }),
    [onChange, value],
  );
  const fields = {
    connection,
    workspaceDisabled,
    channelsDisabled,
    workspaceOptions,
    channelOptions,
    chooseWorkspace,
    chooseChannel,
  };
  const status = connection ? choiceStatus(choices) : "Select a Slack connection to load choices.";
  return (
    <>
      <PickerFields {...fields} />
      <StatusLine>{enabled ? status : ""}</StatusLine>
    </>
  );
}

function PickerFields({
  connection,
  workspaceDisabled,
  channelsDisabled,
  workspaceOptions,
  channelOptions,
  chooseWorkspace,
  chooseChannel,
}: {
  connection: Connection | undefined;
  workspaceDisabled: boolean | undefined;
  channelsDisabled: boolean | undefined;
  workspaceOptions: ComboboxOption[];
  channelOptions: ComboboxOption[];
  chooseWorkspace: (option: ComboboxOption) => void;
  chooseChannel: (option: ComboboxOption) => void;
}) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <FormField id="slack-workspace-picker" label="Choose workspace">
        {(control) => (
          <Combobox
            {...control}
            value=""
            options={workspaceOptions}
            placeholder={connection?.label ?? "Select a Slack connection"}
            empty="No workspace found."
            disabled={!connection || workspaceDisabled || workspaceOptions.length === 0}
            onChange={chooseWorkspace}
          />
        )}
      </FormField>
      <FormField id="slack-channel-picker" label="Add channel">
        {(control) => (
          <Combobox
            {...control}
            value=""
            options={channelOptions}
            placeholder="Select a channel"
            empty="No channels found."
            disabled={!connection || channelsDisabled || channelOptions.length === 0}
            onChange={chooseChannel}
          />
        )}
      </FormField>
    </div>
  );
}
