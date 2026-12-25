/** What can be done to several triggers at once, shared by the trigger list and the public API. */
export const TRIGGER_BULK_ACTIONS = ["enable", "disable", "delete"] as const;
export const TRIGGER_BULK_LIMIT = 100;

export type TriggerBulkAction = (typeof TRIGGER_BULK_ACTIONS)[number];

/** `unchanged` means the trigger was already on or off, as asked. */
export type TriggerBulkStatus = "done" | "unchanged" | "not_found" | "failed";

export interface TriggerBulkResult {
  id: string | null;
  /** The trigger's name, or what the caller asked for when no trigger matched it. */
  name: string;
  status: TriggerBulkStatus;
  /** Why it failed. Null otherwise. */
  message: string | null;
}
