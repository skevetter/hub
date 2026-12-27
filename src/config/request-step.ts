import { z } from "zod";
import { parseConnectionTemplate, validateConnectionTemplate } from "./connection-template.js";
import { expressionPathsInTemplate, type ExpressionPath } from "../workflows/expression.js";

const REQUEST_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export const DEFAULT_REQUEST_MAX_RUNTIME = "30s";
export const MAX_REQUEST_RUNTIME_MS = 5 * 60_000;
export const GITHUB_REQUEST_HOSTS: readonly string[] = ["api.github.com", "uploads.github.com"];
const MAX_HEADERS = 30;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u;
const EXPRESSION = /\$\{\{.*?\}\}/gsu;
const PLACEHOLDER = "paseo-expression";
/** Headers that would change where the request goes or how it is framed. */
const RESERVED_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "te",
  "trailer",
  "expect",
]);

export type RequestBody = string | number | boolean | null | RequestBody[] | RequestBodyObject;
interface RequestBodyObject {
  [key: string]: RequestBody;
}

const RequestBodySchema: z.ZodType<RequestBody> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(RequestBodySchema),
    z.record(z.string(), RequestBodySchema),
  ]),
);

export const HttpRequestSchema = z
  .object({
    method: z.enum(REQUEST_METHODS),
    /** The host is literal. Expressions in the path and query are percent-encoded. */
    url: z.string().min(1),
    /** Literal, a connection's token or a stored key. Event data cannot reach a header. */
    headers: z.record(z.string(), z.string()).optional(),
    /** Text, or a value Hub sends as JSON. Expressions in its strings are rendered. */
    body: RequestBodySchema.optional(),
  })
  .strict();

export type HttpRequest = z.infer<typeof HttpRequestSchema>;

/** Refuses a request that could not be sent safely, before it is saved. */
export function validateHttpRequest(request: HttpRequest, githubConnection?: string): void {
  const url = validateUrl(request.url);
  const headers = Object.entries(request.headers ?? {});
  if (headers.length > MAX_HEADERS) {
    throw new Error(`request has more than ${String(MAX_HEADERS)} headers`);
  }
  for (const [name, value] of headers) {
    validateHeader(name, value);
    if (githubConnection === undefined) {
      validateConnectionTemplate(value, `request header ${name}`, { keys: true });
    }
  }
  if (request.method === "GET" && request.body !== undefined) {
    throw new Error("a GET request has no body");
  }
  if (githubConnection !== undefined)
    validateRequestGitHubConnection(url, headers, githubConnection);
}

function validateHeader(name: string, value: string): void {
  if (!HEADER_NAME.test(name)) throw new Error(`request header name ${name} is not valid`);
  const lower = name.toLowerCase();
  if (RESERVED_HEADERS.has(lower) || lower.startsWith("proxy-")) {
    throw new Error(`request header ${name} is set by Hub and cannot be changed`);
  }
  if (/[\r\n\0]/u.test(value)) throw new Error(`request header ${name} must be one line`);
}

export function validateRequestGitHubConnection(
  url: URL,
  headers: readonly (readonly [string, string])[],
  connection: string,
): void {
  if (url.protocol !== "https:" || !GITHUB_REQUEST_HOSTS.includes(url.host)) {
    throw new Error(`request url must use ${GITHUB_REQUEST_HOSTS.join(" or ")} with GitHub access`);
  }
  let usesToken = false;
  for (const [name, template] of headers) {
    for (const reference of parseConnectionTemplate(template, `request header ${name}`, {
      keys: true,
    })) {
      if (reference.key === true) continue;
      if (reference.slug !== connection) {
        throw new Error(
          `request header ${name} references connection ${reference.slug}, but github.connection is ${connection}`,
        );
      }
      if (reference.value !== "token") {
        throw new Error(
          `request header ${name} must reference the token of connection ${connection}`,
        );
      }
      usesToken = true;
    }
  }
  if (!usesToken)
    throw new Error(`no request header references the token of connection ${connection}`);
}

function validateUrl(template: string): URL {
  const literal = template.replace(EXPRESSION, PLACEHOLDER);
  if (literal.includes("${{")) throw new Error("request url has an unterminated expression");
  let url: URL;
  try {
    url = new URL(literal);
  } catch {
    throw new Error("request url must be an absolute https URL");
  }
  if (url.protocol !== "https:") throw new Error("request url must use https");
  if (url.username !== "" || url.password !== "") {
    throw new Error("request url must not contain a username or password");
  }
  const origin = /^https:\/\/[^/?#\\]*/iu.exec(template)?.[0];
  if (origin === undefined || origin.includes("${{")) {
    throw new Error("request url must start with a literal https://host");
  }
  if (url.hash !== "") throw new Error("request url must not have a fragment");
  return url;
}

/** Every string in the request where `${{ }}` reads run data: the URL and the body. */
export function requestTemplates(request: HttpRequest): string[] {
  return [request.url, ...bodyStrings(request.body)];
}

export function requestExpressionPaths(request: HttpRequest): ExpressionPath[] {
  return requestTemplates(request).flatMap((template) => expressionPathsInTemplate(template));
}

function bodyStrings(body: RequestBody | undefined): string[] {
  if (typeof body === "string") return [body];
  if (Array.isArray(body)) return body.flatMap(bodyStrings);
  if (typeof body === "object" && body !== null) return Object.values(body).flatMap(bodyStrings);
  return [];
}
