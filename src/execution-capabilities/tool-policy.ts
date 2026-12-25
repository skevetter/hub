import type { IntegrationToolGrants } from "../integration-tools/grants.js";
import type { JsonValue } from "../config/compiler.js";
import { HUB_MCP_SERVER, type AuthoredMcpServers } from "../config/mcp-servers.js";
import type { ToolPolicy } from "../daemons/protocol.js";
import {
  executionToolDefinitions,
  type AllowedOutput,
  type OutputExecutorRegistry,
} from "./outputs.js";

export function executionToolPolicy(input: {
  allowOutputs: readonly AllowedOutput[];
  outputContext: unknown;
  outputSchema?: JsonValue;
  tools?: IntegrationToolGrants;
  capabilities: OutputExecutorRegistry;
  mcpServers?: AuthoredMcpServers;
}): ToolPolicy {
  const materializedOutputs = input.capabilities.materialize(
    input.allowOutputs,
    input.outputContext,
  );
  const hubTools = executionToolDefinitions(
    input.outputSchema,
    materializedOutputs,
    input.tools,
  ).map((tool) => ({ kind: "mcp" as const, server: HUB_MCP_SERVER, tool: tool.name }));
  const authored = Object.entries(input.mcpServers ?? {}).flatMap(([server, definition]) =>
    (definition.allow_tools ?? []).map((tool) => ({ kind: "mcp" as const, server, tool })),
  );
  return { preapproved: [...hubTools, ...authored] };
}
