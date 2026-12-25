import { parseConnectionTemplate } from "../config/connection-template.js";
import { mcpSecretTemplates } from "../config/mcp-servers.js";
import type { AgentExecutionRecord } from "../db/types.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";

export function temporaryCredentialFact(intent: LaunchMachineIntent | null): boolean | null {
  if (intent === null) return null;
  try {
    return (
      intent.github !== undefined ||
      Object.values({ ...intent.environment.env, ...intent.env }).some(
        (value) => parseConnectionTemplate(value).length > 0,
      ) ||
      mcpSecretTemplates(intent.mcpServers ?? {}).length > 0
    );
  } catch {
    return null;
  }
}

/**
 * Whether the next dispatch into a session starts a new agent in its place: no turn is under way,
 * and an earlier one ran on a credential that has expired, or on one nothing is known about.
 */
export function finishedSessionRotates(
  executions: readonly Pick<
    AgentExecutionRecord,
    "status" | "usedTemporaryCredentials" | "launchIntent"
  >[],
): boolean {
  if (executions.some(({ status }) => status === "spawning" || status === "running")) return false;
  return executions.some(
    ({ usedTemporaryCredentials, launchIntent }) =>
      (usedTemporaryCredentials ?? temporaryCredentialFact(launchIntent)) !== false,
  );
}
