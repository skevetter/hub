import { isMap, isSeq, parseDocument, type Document } from "yaml";
import { convertRunToSteps } from "../triggers/configuration/editor-step-yaml.js";
import { writeKeepingSpacing } from "../triggers/configuration/yaml-spacing.js";
import { actionRequest, authHeaders, type ServiceDefinition } from "./catalog.js";

function parse(yaml: string): Document {
  const document = parseDocument(yaml, { compat: ["timestamp"] });
  if (document.errors.length > 0 || !isMap(document.contents)) {
    throw new Error("Fix the YAML before adding to it.");
  }
  return document;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function parsedValue(document: Document): Record<string, unknown> {
  const value: unknown = document.toJS();
  return isRecord(value) ? value : {};
}

function freeId(document: Document, wanted: string): string {
  const taken = new Set(
    asList(parsedValue(document)["steps"]).map((step) => (isRecord(step) ? step["id"] : undefined)),
  );
  for (let number = 1; ; number++) {
    const id = number === 1 ? wanted : `${wanted}-${String(number)}`;
    if (!taken.has(id)) return id;
  }
}

/** Appends a service action as a request step. A `run` trigger becomes a list of steps first. */
export function insertServiceAction(
  yaml: string,
  service: ServiceDefinition,
  actionId: string,
  options: { hosts?: readonly string[]; body?: unknown } = {},
): string {
  const document = parse(yaml);
  if (document.has("run")) {
    const script = document.hasIn(["run", "script"]);
    convertRunToSteps(document, { action: script ? "script" : "prompt" });
  }
  const request = actionRequest(service, actionId, options.hosts);
  const step = {
    id: freeId(document, `${service.id}-${actionId}`),
    request: { ...request, ...(options.body === undefined ? {} : { body: options.body }) },
  };
  const node = document.createNode(step, { aliasDuplicateObjects: false });
  const steps = document.get("steps", true);
  if (isSeq(steps)) steps.add(node);
  else document.set("steps", document.createNode([node]));
  return writeKeepingSpacing(yaml, document);
}

/** An agent an MCP server can be added to: the `run`, or one agent step. */
export interface AgentPlace {
  path: (string | number)[];
  label: string;
}

export function agentPlaces(yaml: string): AgentPlace[] {
  let value: Record<string, unknown>;
  try {
    value = parsedValue(parse(yaml));
  } catch {
    return [];
  }
  const isAgent = (step: unknown) =>
    isRecord(step) && !("script" in step) && !("request" in step) && !("notify" in step);
  const run = value["run"];
  if (run !== undefined) return isAgent(run) ? [{ path: ["run"], label: "the agent" }] : [];
  return asList(value["steps"]).flatMap((step, index) => {
    if (!isRecord(step) || !isAgent(step)) return [];
    const { id } = step;
    const label = `step ${typeof id === "string" ? id : String(index + 1)}`;
    return [{ path: ["steps", index], label }];
  });
}

export function insertServiceServer(
  yaml: string,
  service: ServiceDefinition,
  place: AgentPlace,
): string {
  if (service.mcp === undefined) throw new Error(`${service.name} has no MCP server`);
  const document = parse(yaml);
  const path = [...place.path, "mcp_servers", service.id];
  if (document.hasIn(path)) throw new Error(`${place.label} already has ${service.name}`);
  document.setIn(
    path,
    document.createNode({ ...service.mcp, headers: authHeaders(service, service.keyName) }),
  );
  return writeKeepingSpacing(yaml, document);
}
