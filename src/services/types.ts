/** A field the key form asks for when a service's credential is more than one pasted string. */
export interface CredentialField {
  id: string;
  label: string;
  secret: boolean;
}

export interface ServiceRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** May contain the ALL_CAPS placeholders listed in `placeholders.ts`. */
  url: string;
  headers?: Readonly<Record<string, string>>;
  body?: unknown;
}

export interface ServiceAction {
  id: string;
  title: string;
  request: ServiceRequest;
}

/**
 * A service Hub knows how to talk to. An entry grants nothing: it pre-fills a stored key and
 * offers request steps and MCP servers which the author reads and edits as ordinary YAML.
 */
export interface ServiceDefinition {
  id: string;
  name: string;
  /** Where the key may be sent. A customer's own host is asked for separately. */
  hosts: readonly string[];
  /** Set when each customer has a host of their own. */
  ownHost?: { label: string; suffix: string; placeholder: string };
  keyName: string;
  keyHelp: string;
  keyHelpUrl: string;
  /** Without this the pasted string is the stored value. */
  credential?: {
    fields: readonly CredentialField[];
    compose: (values: Readonly<Record<string, string>>) => string;
  };
  authHeader: { name: string; format: string };
  /** Fixed and not secret. */
  extraHeaders?: Readonly<Record<string, string>>;
  /** A harmless read that proves the key works. */
  check?: { method: "GET"; url: string };
  actions: readonly ServiceAction[];
  /** The service's own hosted MCP server, when it accepts a key. */
  mcp?: { type: "http" | "sse"; url: string };
}
