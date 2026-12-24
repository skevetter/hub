import { parseConnectionTemplate } from "../config/connection-template.js";
import { mcpSecretTemplates } from "../config/mcp-servers.js";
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
