import { decodeEntitlementDenialFailureReason } from "../entitlements/denial.js";
import { REQUEST_INTERRUPTED_REASON } from "./request-step-reasons.js";
import { SCRIPT_DAEMON_OFFLINE_REASON } from "./script-step-reasons.js";

export type RetriedStepKind = "agent" | "script" | "request";

/** The start of a request failure where the service was never reached, or the answer was lost. */
export const REQUEST_UNREACHABLE_PREFIX = "request failed (network)";

/**
 * Reasons which end a run whatever `retry` says: a person's answer, a limit, or a verdict on the
 * run rather than on one attempt of one step.
 */
export const NEVER_RETRIED_REASONS: ReadonlySet<string> = new Set([
  "approval_rejected",
  "run_cost_limit",
  "repeat_exhausted",
  "concurrency_group_invalid",
  "whole_run_timeout",
  "workflow_timed_out",
  "execution_authority_stopped",
]);

/**
 * Failures Hub can tell are not the step's own verdict, per kind of step. Everything else is the
 * step's verdict: a wrong answer, a timeout the author set, a permission nobody gave.
 */
const TRANSIENT_REASONS: Readonly<Record<RetriedStepKind, ReadonlySet<string>>> = {
  // The daemon went away, or the launch never reached an agent. `daemon_timeout` is `startup_timeout`.
  agent: new Set([
    "daemon_disconnected",
    "daemon_restarted",
    "daemon_unreachable",
    "daemon_timeout",
  ]),
  script: new Set([SCRIPT_DAEMON_OFFLINE_REASON]),
  request: new Set([REQUEST_INTERRUPTED_REASON]),
};

const TRANSIENT_STATUSES = /^request returned HTTP (408|429|500|502|503|504)$/u;

export function isTransientFailure(kind: RetriedStepKind, reason: string): boolean {
  if (TRANSIENT_REASONS[kind].has(reason)) return true;
  if (kind !== "request") return false;
  return (
    TRANSIENT_STATUSES.test(reason) ||
    reason.startsWith(REQUEST_UNREACHABLE_PREFIX) ||
    reason.startsWith("request timed out") ||
    // The step's own deadline, found by the sweep rather than by the request.
    reason === "step_hard_timeout"
  );
}

export function isRetryable(
  kind: RetriedStepKind,
  condition: "transient" | "any",
  reason: string,
): boolean {
  if (NEVER_RETRIED_REASONS.has(reason)) return false;
  if (decodeEntitlementDenialFailureReason(reason) !== undefined) return false;
  return condition === "any" || isTransientFailure(kind, reason);
}
