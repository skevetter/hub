import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { OperationAuthenticator } from "../auth/operation-auth.js";
import { registerResponseLifecycle } from "../http/response-lifecycle.js";
import { publicOperation, type PublicOperationId } from "./operation-manifest.js";

export const MCP_PATH = "/api/v1/mcp";

interface HubTool {
  name: string;
  operation: PublicOperationId;
  /** What the call does to the Hub, for a client that asks before it lets an agent act. */
  effect: "read" | "change" | "destroy";
}

const TOOLS: readonly HubTool[] = [
  { name: "list_triggers", operation: "listTriggers", effect: "read" },
  { name: "validate_trigger", operation: "validateTrigger", effect: "read" },
  { name: "install_trigger", operation: "installTrigger", effect: "change" },
  { name: "change_triggers", operation: "bulkTriggers", effect: "destroy" },
  { name: "list_trigger_revisions", operation: "listTriggerRevisions", effect: "read" },
  { name: "resume_trigger", operation: "resumeTrigger", effect: "change" },
  { name: "run_trigger", operation: "dispatchManualRun", effect: "change" },
  { name: "list_runs", operation: "listRuns", effect: "read" },
  { name: "get_run", operation: "getRun", effect: "read" },
  { name: "stop_run", operation: "stopRun", effect: "destroy" },
  { name: "rerun_run", operation: "rerunRun", effect: "change" },
  { name: "answer_approval", operation: "decideStep", effect: "change" },
  { name: "list_projects", operation: "listProjects", effect: "read" },
  { name: "list_configuration_resources", operation: "listConfigurationResources", effect: "read" },
  { name: "list_setup_resources", operation: "listSetupResources", effect: "read" },
];

type Json = z.infer<ReturnType<typeof z.json>>;

// The SDK takes a schema as an object with any keys.
interface ObjectSchema extends Record<string, unknown> {
  type: "object";
  properties: Record<string, Json>;
  required: string[];
}

const jsonObjectSchema = z.object({
  properties: z.record(z.string(), z.json()).default({}),
  required: z.array(z.string()).default([]),
});

/** The arguments a tool takes: the operation's path, query and body fields in one object. */
function inputSchema(id: PublicOperationId): ObjectSchema {
  const { pathSchema, querySchema, requestSchema } = publicOperation(id);
  const merged: ObjectSchema = { type: "object", properties: {}, required: [] };
  for (const schema of [pathSchema, querySchema, requestSchema]) {
    if (schema === undefined) continue;
    const part = jsonObjectSchema.parse(
      z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }),
    );
    Object.assign(merged.properties, part.properties);
    merged.required.push(...part.required);
  }
  if (id === "rerunRun") {
    merged.properties["idempotencyKey"] = {
      type: "string",
      description: "The same key on the same run returns the same new run.",
    };
  }
  return merged;
}

function toolDefinition({ name, operation, effect }: HubTool) {
  const { summary, description, scope } = publicOperation(operation);
  return {
    name,
    title: summary,
    description: `${description} Needs the ${scope} scope.`,
    inputSchema: inputSchema(operation),
    annotations: { readOnlyHint: effect === "read", destructiveHint: effect === "destroy" },
  };
}

/** The request the same call would make over HTTP, carrying the caller's own credential. */
function operationRequest(
  caller: Request,
  id: PublicOperationId,
  args: Record<string, unknown>,
): Request {
  const operation = publicOperation(id);
  const rest = { ...args };
  const headers = new Headers({ authorization: caller.headers.get("authorization") ?? "" });
  const path = operation.path.replaceAll(/\{(\w+)\}/gu, (_, field: string) => {
    const value = rest[field];
    delete rest[field];
    return encodeURIComponent(typeof value === "string" && value !== "" ? value : "missing");
  });
  const url = new URL(path, caller.url);
  if (id === "rerunRun" && typeof rest["idempotencyKey"] === "string") {
    headers.set("idempotency-key", rest["idempotencyKey"]);
    delete rest["idempotencyKey"];
  }
  // An agent rarely needs every trigger's YAML, which is most of the answer's size.
  if (id === "listTriggers") rest["view"] ??= "summary";
  if (operation.querySchema !== undefined) {
    for (const [field, value] of Object.entries(rest)) url.searchParams.set(field, String(value));
  }
  if (operation.requestSchema === undefined) {
    return new Request(url, { method: operation.method.toUpperCase(), headers });
  }
  headers.set("content-type", "application/json");
  return new Request(url, { method: "POST", headers, body: JSON.stringify(rest) });
}

export interface OperatorMcpOptions {
  authenticator: OperationAuthenticator;
  invoke: (id: PublicOperationId, request: Request) => Promise<Response>;
}

/**
 * The public API as MCP tools. Each call goes through the operation it names, so a credential can
 * do exactly what it can over HTTP: same scopes, validation, limits and answers.
 */
export async function handleOperatorMcp(
  request: Request,
  { authenticator, invoke }: OperatorMcpOptions,
): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json(
      { error: "method_not_allowed" },
      { status: 405, headers: { Allow: "POST" } },
    );
  }
  // Any scope will do to connect; a credential without this one is still a real credential.
  const connecting = await authenticator.authorize(request, "projects:read");
  if (connecting.status === "unauthorized") {
    return Response.json(
      { error: "unauthorized" },
      { status: 401, headers: { "WWW-Authenticate": "Bearer" } },
    );
  }
  const handler = createMcpHandler(() => createServer(request, invoke), { legacy: "stateless" });
  const close = () => handler.close();
  const response = await handler.fetch(request);
  return registerResponseLifecycle(response, { onFinish: close, onAbort: close });
}

function createServer(caller: Request, invoke: OperatorMcpOptions["invoke"]): McpServer["server"] {
  // Registered on the raw server so the operations' own JSON Schemas are advertised unchanged.
  const { server } = new McpServer({ name: "paseo-hub", version: "1.0.0" });
  server.registerCapabilities({ tools: {} });
  server.setRequestHandler("tools/list", () => ({ tools: TOOLS.map(toolDefinition) }));
  server.setRequestHandler("tools/call", async ({ params }) => {
    const tool = TOOLS.find(({ name }) => name === params.name);
    if (tool === undefined) {
      return { content: [{ type: "text", text: `Unknown tool: ${params.name}` }], isError: true };
    }
    const response = await invoke(
      tool.operation,
      operationRequest(caller, tool.operation, params.arguments ?? {}),
    );
    return {
      content: [{ type: "text", text: await response.text() }],
      isError: !response.ok,
    };
  });
  return server;
}
