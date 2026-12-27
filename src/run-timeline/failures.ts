import { isOfflineReason } from "../daemons/offline-mark.js";
import { PERMISSION_REQUIRED_PREFIX } from "../daemons/permission-wait.js";
import { decodeEntitlementDenialFailureReason } from "../entitlements/denial.js";
import { RUN_COST_LIMIT_REASON } from "../limits/gate.js";
import { APPROVAL_REJECTED_REASON, CHECKS_UNAVAILABLE_REASON } from "../workflows/wait-output.js";
import { REPEAT_EXHAUSTED_REASON } from "../workflows/repeat.js";
import { REQUEST_INTERRUPTED_REASON } from "../workflows/request-step-reasons.js";
import {
  NOTIFY_FAILED_PREFIX,
  NOTIFY_INTERRUPTED_REASON,
} from "../workflows/notify-step-reasons.js";
import {
  SCRIPT_DAEMON_OFFLINE_REASON,
  SCRIPT_NO_TOKEN_PREFIX,
} from "../workflows/script-step-reasons.js";
import { NO_WORKTREE_PREFIX } from "../worktrees/reasons.js";
import { WORKTREE_MISSING_REASON } from "../daemons/terminals/script.js";
import { TOKEN_NOT_RECEIVED_REASON } from "../daemons/terminals/script-token.js";

/** What the engine records for a step its `if` passed over, and what every reader is told. */
export const CONDITION_FALSE_REASON = "condition_false";
export const CONDITION_FALSE_MESSAGE = "Skipped: its if condition was false.";

const PHRASES = {
  idle_timeout: "the agent was idle too long",
  run_timeout: "the run reached its time limit",
  agent_interrupted: "the agent stopped before it finished",
  agent_failed: "the agent run failed",
  host_unavailable: "the daemon could not be reached",
  daemon_restarted: "the daemon restarted while the agent was working",
  daemon_offline: "the daemon was offline until the deadline",
  launch_failed: "the agent could not be started",
  credentials_unavailable: "access for the run was not available",
  configuration_error: "the trigger configuration could not be applied",
  limit_reached: "the organization's run limit was reached",
  cost_limit_reached: "the run reached its cost limit",
  permission_required: "the agent needed a permission nobody could grant",
  script_timeout: "the script reached its time limit",
  script_interrupted: "the script was interrupted by a restart",
  script_unavailable: "this Hub cannot run scripts",
  request_timeout: "the HTTP request reached its time limit",
  request_interrupted: "the HTTP request was interrupted by a restart",
  request_failed: "the HTTP request could not be sent",
  notify_interrupted: "the notification was interrupted by a restart",
  notify_failed: "the notification could not be sent",
  approval_rejected: "the approval was rejected",
  checks_unavailable: "the CI checks could not be read",
  repeat_exhausted: "the repeated steps used every pass",
  failed: "the run failed",
} as const;

type FixedFailureCode = keyof typeof PHRASES;
export type TimelineFailurePhrase =
  | { code: FixedFailureCode; phrase: (typeof PHRASES)[FixedFailureCode] }
  | { code: "script_failed"; phrase: `the script exited with code ${number}` }
  | { code: "request_rejected"; phrase: `the service answered HTTP ${number}` };

const REASONS: Readonly<Record<string, FixedFailureCode>> = {
  step_idle_timeout: "idle_timeout",
  step_hard_timeout: "run_timeout",
  workflow_timed_out: "run_timeout",
  agent_interrupted: "agent_interrupted",
  agent_execution_failed: "agent_failed",
  daemon_disconnected: "host_unavailable",
  daemon_unreachable: "host_unavailable",
  daemon_not_registered: "host_unavailable",
  daemon_timeout: "host_unavailable",
  daemon_restarted: "daemon_restarted",
  [SCRIPT_DAEMON_OFFLINE_REASON]: "host_unavailable",
  launch_failed: "launch_failed",
  workflow_environment_unavailable: "launch_failed",
  execution_credentials_unavailable: "credentials_unavailable",
  execution_authority_stopped: "credentials_unavailable",
  mcp_connection_host_refused: "credentials_unavailable",
  stored_key_unavailable: "credentials_unavailable",
  tenant_authority_mismatch: "credentials_unavailable",
  workflow_configuration_revision_required: "configuration_error",
  workflow_value_evaluation_failed: "configuration_error",
  workflow_condition_evaluation_failed: "configuration_error",
  concurrency_group_invalid: "configuration_error",
  [TOKEN_NOT_RECEIVED_REASON]: "credentials_unavailable",
  [WORKTREE_MISSING_REASON]: "launch_failed",
  [RUN_COST_LIMIT_REASON]: "cost_limit_reached",
  "script interrupted: Hub restarted while it was running": "script_interrupted",
  "This Hub cannot run scripts: it has no daemon terminal channel.": "script_unavailable",
  [REQUEST_INTERRUPTED_REASON]: "request_interrupted",
  [NOTIFY_INTERRUPTED_REASON]: "notify_interrupted",
  [APPROVAL_REJECTED_REASON]: "approval_rejected",
  [REPEAT_EXHAUSTED_REASON]: "repeat_exhausted",
};

/** Every whole reason with its own words. `retry` says of each whether it may pass. */
export const NAMED_FAILURE_REASONS: readonly string[] = Object.keys(REASONS);

/** Reasons whose tail carries detail that is never shown. */
const PREFIXES: readonly (readonly [string, FixedFailureCode])[] = [
  [SCRIPT_NO_TOKEN_PREFIX, "credentials_unavailable"],
  [NO_WORKTREE_PREFIX, "launch_failed"],
  ["script timed out", "script_timeout"],
  ["request timed out", "request_timeout"],
  ["request failed", "request_failed"],
  [NOTIFY_FAILED_PREFIX, "notify_failed"],
  [PERMISSION_REQUIRED_PREFIX, "permission_required"],
  [CHECKS_UNAVAILABLE_REASON, "checks_unavailable"],
];

/** A reason that ends in a number, which is the only part of it that is shown. */
function numberedPhrase(reason: string): TimelineFailurePhrase | undefined {
  const exit = /^script exited ([0-9]+)$/u.exec(reason);
  if (exit !== null && exit[0] === reason) {
    const code = Number(exit[1]);
    if (code <= 255)
      return {
        code: "script_failed",
        phrase: `the script exited with code ${code}`,
      };
  }
  const rejected = /^request returned HTTP ([1-5][0-9]{2})$/u.exec(reason);
  if (rejected !== null && rejected[0] === reason) {
    const answered = Number(rejected[1]);
    return {
      code: "request_rejected",
      phrase: `the service answered HTTP ${answered}`,
    };
  }
  return undefined;
}

function fixed(code: FixedFailureCode): TimelineFailurePhrase {
  return { code, phrase: PHRASES[code] };
}

export function failurePhrase(
  reason: unknown,
  status?: "running" | "succeeded" | "failed" | "timed_out",
): TimelineFailurePhrase {
  // Ahead of the timeout: the time ran out, but the daemon is what to look at.
  if (typeof reason === "string" && isOfflineReason(reason)) return fixed("daemon_offline");
  if (status === "timed_out") return fixed("run_timeout");
  if (typeof reason !== "string") return fixed("failed");
  if (Object.hasOwn(REASONS, reason)) {
    const code = REASONS[reason];
    if (code === undefined)
      throw new Error("timeline failures invariant: expected a code for an own reason");
    return fixed(code);
  }
  const numbered = numberedPhrase(reason);
  if (numbered !== undefined) return numbered;
  const prefixed = PREFIXES.find(([prefix]) => reason.startsWith(prefix));
  if (prefixed !== undefined) return fixed(prefixed[1]);
  if (decodeEntitlementDenialFailureReason(reason) !== undefined) return fixed("limit_reached");
  return fixed("failed");
}
