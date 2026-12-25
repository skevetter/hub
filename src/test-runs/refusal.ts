export const testRefusalMessages = {
  not_allowed: "Only owners and admins can test a trigger.",
  trigger_missing: "The trigger is gone.",
  manual_trigger: "A manual trigger is tried with Run now.",
  payload_expired: "Hub no longer holds that event's content.",
  event_type_mismatch: "That event is not one this trigger listens for.",
  event_unreadable: "Hub could not read the trigger's inputs from that event.",
} as const;

export type TestRefusal = keyof typeof testRefusalMessages;
