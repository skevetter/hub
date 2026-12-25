import { z } from "zod";
import type { McpServerConfig } from "../daemons/protocol.js";
import {
  parseConnectionTemplate,
  validateConnectionTemplate,
  type TemplateOptions,
} from "./connection-template.js";

/** Hub's own tools are served under this name, so a trigger cannot take it. */
export const HUB_MCP_SERVER = "hub";
const MAX_MCP_SERVERS = 10;
const MAX_ENTRIES = 30;
const SERVER_NAME = /^[a-z][a-z0-9_-]{0,63}$/u;
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
/** A header or variable with one of these words in its name holds a credential. */
const CREDENTIAL_NAME = /authorization|cookie|token|secret|password|api[-_]?key/iu;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Headers that would change where the request goes or how it is framed. */
const RESERVED_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection"]);

const AllowToolsSchema = z.array(z.string().regex(TOOL_NAME)).max(100).optional();
const StringMapSchema = z.record(z.string(), z.string()).optional();

const RemoteMcpServerSchema = z
  .object({
    type: z.enum(["http", "sse"]),
    /** Literal. Neither event data nor a connection can choose where the server is. */
    url: z.string().min(1),
    headers: StringMapSchema,
    /** Tools of this server the agent may call without asking. Nothing is allowed by default. */
    allow_tools: AllowToolsSchema,
  })
  .strict();

const StdioMcpServerSchema = z
  .object({
    type: z.literal("stdio"),
    command: z.string().min(1),
    args: z.array(z.string()).max(100).optional(),
    env: StringMapSchema,
    allow_tools: AllowToolsSchema,
  })
  .strict();

export const McpServerSchema = z.discriminatedUnion("type", [
  RemoteMcpServerSchema,
  StdioMcpServerSchema,
]);
export const McpServersSchema = z.record(z.string(), McpServerSchema);

export type AuthoredMcpServer = z.infer<typeof McpServerSchema>;
export type AuthoredMcpServers = z.infer<typeof McpServersSchema>;

/** Refuses servers that could not be launched safely, before the trigger is saved. */
export function validateMcpServers(servers: AuthoredMcpServers, path: string): void {
  const entries = Object.entries(servers);
  if (entries.length > MAX_MCP_SERVERS) {
    throw new Error(`${path} has more than ${String(MAX_MCP_SERVERS)} servers`);
  }
  for (const [name, server] of entries) {
    const at = `${path}.${name}`;
    if (!SERVER_NAME.test(name)) {
      throw new Error(`${at}: a server name uses lowercase letters, digits, - and _`);
    }
    if (name === HUB_MCP_SERVER) throw new Error(`${at}: the name hub is used by Hub's own tools`);
    if (server.type === "stdio") validateStdio(server, at);
    else validateRemote(server, at);
  }
}

function validateRemote(server: z.infer<typeof RemoteMcpServerSchema>, path: string): void {
  validateUrl(server.url, `${path}.url`);
  for (const [name, value] of boundedEntries(server.headers, `${path}.headers`)) {
    const at = `${path}.headers.${name}`;
    if (!HEADER_NAME.test(name)) throw new Error(`${at} is not a valid header name`);
    const lower = name.toLowerCase();
    if (RESERVED_HEADERS.has(lower) || lower.startsWith("proxy-")) {
      throw new Error(`${at} is set by the MCP client and cannot be changed`);
    }
    validateValue(name, value, at, { keys: true });
    if (usesStoredKey(value) && !server.url.startsWith("https:")) {
      throw new Error(`${at}: a stored key is only sent over https`);
    }
  }
}

function usesStoredKey(value: string): boolean {
  return parseConnectionTemplate(value, "header", { keys: true }).some(({ key }) => key === true);
}

function validateStdio(server: z.infer<typeof StdioMcpServerSchema>, path: string): void {
  requireLiteral(server.command, `${path}.command`);
  for (const [index, arg] of (server.args ?? []).entries()) {
    requireLiteral(arg, `${path}.args.${String(index)}`);
  }
  for (const [name, value] of boundedEntries(server.env, `${path}.env`)) {
    const at = `${path}.env.${name}`;
    if (!ENV_NAME.test(name)) throw new Error(`${at} is not a valid variable name`);
    validateValue(name, value, at);
  }
}

function boundedEntries(map: Readonly<Record<string, string>> | undefined, path: string) {
  const entries = Object.entries(map ?? {});
  if (entries.length > MAX_ENTRIES) {
    throw new Error(`${path} has more than ${String(MAX_ENTRIES)} entries`);
  }
  return entries;
}

function validateValue(
  name: string,
  value: string,
  path: string,
  options: TemplateOptions = {},
): void {
  if (/[\r\n\0]/u.test(value)) throw new Error(`${path} must be one line`);
  validateConnectionTemplate(value, path, options);
  if (CREDENTIAL_NAME.test(name) && parseConnectionTemplate(value, path, options).length === 0) {
    const stored = options.keys === true ? " or ${{ paseo.keys.<name> }}" : "";
    throw new Error(
      `${path} looks like a credential. A trigger must not contain one; use \${{ paseo.connections.<slug>.<value> }}${stored}`,
    );
  }
}

function requireLiteral(value: string, path: string): void {
  if (value.includes("${{")) throw new Error(`${path} is literal and takes no \${{ }} expression`);
  if (value.includes("\0")) throw new Error(`${path} must not contain NUL bytes`);
}

function validateUrl(value: string, path: string): void {
  requireLiteral(value, path);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${path} must be an absolute URL`);
  }
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !loopback) {
    throw new Error(`${path} must use https; http is allowed only for localhost`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error(`${path} must not contain a username or password`);
  }
}

export interface McpSecretTemplate {
  template: string;
  /** Set for a header: where it is sent, which decides what may be put in it. */
  url?: URL | undefined;
  path: string;
}

/** Every value of the servers which reads a connection, with where it will be sent. */
export function mcpSecretTemplates(servers: AuthoredMcpServers): McpSecretTemplate[] {
  return Object.entries(servers).flatMap(([name, server]) => {
    const values = server.type === "stdio" ? server.env : server.headers;
    const field = server.type === "stdio" ? "env" : "headers";
    const url = server.type === "stdio" ? undefined : new URL(server.url);
    return Object.entries(values ?? {})
      .filter(
        ([, template]) =>
          parseConnectionTemplate(template, "environment", { keys: url !== undefined }).length > 0,
      )
      .map(([key, template]) => ({
        template,
        path: `mcp_servers.${name}.${field}.${key}`,
        url,
      }));
  });
}

/** The servers in the daemon's shape, with each connection reference replaced by its value. */
export function mcpServerConfigs(
  servers: AuthoredMcpServers,
  resolved: ReadonlyMap<string, string>,
): Record<string, McpServerConfig> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [name, serverConfig(name, server, resolved)]),
  );
}

function serverConfig(
  name: string,
  server: AuthoredMcpServer,
  resolved: ReadonlyMap<string, string>,
): McpServerConfig {
  const field = server.type === "stdio" ? "env" : "headers";
  const fill = (values: Readonly<Record<string, string>>) =>
    Object.fromEntries(
      Object.entries(values).map(([key, value]) => [
        key,
        resolved.get(`mcp_servers.${name}.${field}.${key}`) ?? value,
      ]),
    );
  if (server.type === "stdio") {
    return {
      type: "stdio",
      command: server.command,
      ...(server.args === undefined ? {} : { args: [...server.args] }),
      ...(server.env === undefined ? {} : { env: fill(server.env) }),
    };
  }
  return {
    type: server.type === "sse" ? "sse" : "http",
    url: server.url,
    ...(server.headers === undefined ? {} : { headers: fill(server.headers) }),
  };
}
