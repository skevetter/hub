import { readScriptStepResult } from "../workflows/script-output.js";

/** A script that ran and failed says only its exit code, so what it printed last says why. */
const EXIT_REASON = /^script exited [0-9]+$/u;
const LINE_LIMIT = 200;

/**
 * The failure reason with the script's own last line in front of the exit code. A reader who may
 * not see script output gets the reason unchanged.
 */
export function scriptFailureReason(reason: string, output: unknown): string {
  if (!EXIT_REASON.test(reason)) return reason;
  const line = readScriptStepResult(output)
    ?.output_tail.split("\n")
    .map((text) => text.trim())
    .findLast((text) => text !== "");
  if (line === undefined) return reason;
  // Hub's own templates print "refused: <why>" before they exit.
  const message = line.replace(/^refused: /u, "");
  const shown = message.length > LINE_LIMIT ? `${message.slice(0, LINE_LIMIT)}…` : message;
  return `${shown} (${reason})`;
}

/** The run's reason, explained by the script step that gave it. */
export function runFailureReason(
  reason: string,
  steps: readonly { failureReason: string | null; isAgent: boolean; output: unknown }[],
): string {
  const failed = steps.findLast((step) => !step.isAgent && step.failureReason === reason);
  return failed === undefined ? reason : scriptFailureReason(reason, failed.output);
}
