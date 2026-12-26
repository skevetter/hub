import type { TriggerRunRecord } from "../db/types.js";
import { SKIPPED_REJECTION_CODE } from "./invocation.js";

export const FAILED_RUN_FILTER = "unsuccessful";
export const FAILED_RUN_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "timed_out",
  "rejected",
]);

/** Failed and timed out read as one outcome, Did not finish, wherever a run shows one status. */
export const DID_NOT_FINISH_FILTER = "did_not_finish";
export const DID_NOT_FINISH_STATUSES: ReadonlySet<string> = new Set(["failed", "timed_out"]);

export type RunStatusFilter =
  | TriggerRunRecord["status"]
  | typeof FAILED_RUN_FILTER
  | typeof DID_NOT_FINISH_FILTER;

export function runStatusesFor(filter: RunStatusFilter): ReadonlySet<string> {
  if (filter === FAILED_RUN_FILTER) return FAILED_RUN_STATUSES;
  return filter === DID_NOT_FINISH_FILTER ? DID_NOT_FINISH_STATUSES : new Set([filter]);
}

/**
 * SQL which is true for a run unless it was skipped because its trigger was busy. A skip is not a
 * failure, and says nothing about how the trigger is doing.
 */
export function notSkipped(rejection: string): string {
  return `(${rejection} ->> 'code') is distinct from '${SKIPPED_REJECTION_CODE}'`;
}
