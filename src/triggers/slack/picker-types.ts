export interface SlackPickerChoices {
  workspace: { id: string; name: string };
  channels: { id: string; name: string }[];
  availability: "available" | "missing_scope" | "rate_limited" | "unauthorized" | "unavailable";
  publicChannels: boolean;
  privateChannels: boolean;
  partial: boolean;
}
