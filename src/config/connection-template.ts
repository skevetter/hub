import type { ConnectionResolutionContext, ConnectionResolver } from "./connections.js";

const CONNECTION_EXPRESSION =
  /^\s*paseo\.connections\.([a-z0-9]+(?:-[a-z0-9]+)*)\.([a-z][a-z0-9_-]*)\s*$/u;

const KEY_EXPRESSION = /^\s*paseo\.keys\.([a-z0-9]+(?:-[a-z0-9]+)*)\s*$/u;

export interface ConnectionReference {
  /** The connection's slug, or the stored key's name. */
  slug: string;
  value: string;
  /** Set for `paseo.keys.<name>`, which only places that send to a known host accept. */
  key?: boolean;
}

export interface TemplateOptions {
  /** Stored keys are bound to hosts, so only request and MCP server headers take them. */
  keys?: boolean;
}

export function validateConnectionTemplate(
  template: string,
  path: string,
  options: TemplateOptions = {},
): void {
  parseConnectionTemplate(template, path, options);
}

export function parseConnectionTemplate(
  template: string,
  path = "environment",
  options: TemplateOptions = {},
): readonly ConnectionReference[] {
  return locateReferences(template, path, options).map(({ reference }) => reference);
}

interface LocatedReference {
  reference: ConnectionReference;
  start: number;
  end: number;
}

function locateReferences(
  template: string,
  path: string,
  options: TemplateOptions,
): LocatedReference[] {
  const found: LocatedReference[] = [];
  const expected =
    options.keys === true
      ? "paseo.connections.<slug>.<value> or paseo.keys.<name>"
      : "paseo.connections.<slug>.<value>";
  let cursor = 0;

  while (cursor < template.length) {
    const start = template.indexOf("${{", cursor);
    if (start < 0) break;
    const end = template.indexOf("}}", start + 3);
    if (end < 0) {
      throw new Error(`${path} contains an unterminated interpolation; expected ${expected}`);
    }
    const reference = referenceIn(template.slice(start + 3, end), options);
    if (reference === undefined) {
      throw new Error(
        `${path} contains unsupported interpolation ${template.slice(start, end + 2)}; expected ${expected}`,
      );
    }
    cursor = end + 2;
    found.push({ reference, start, end: cursor });
  }

  return found;
}

function referenceIn(
  expression: string,
  options: TemplateOptions,
): ConnectionReference | undefined {
  const [, keyName] = KEY_EXPRESSION.exec(expression) ?? [];
  if (keyName !== undefined && options.keys === true) {
    return { slug: keyName, value: "", key: true };
  }
  const [, slug, value] = CONNECTION_EXPRESSION.exec(expression) ?? [];
  return slug === undefined || value === undefined ? undefined : { slug, value };
}

/** A place which also takes stored keys, because it knows where the value will be sent. */
export interface StoredKeyPlace {
  path: string;
  storedKey: ((name: string) => Promise<string>) | undefined;
}

export async function resolveConnectionTemplate(
  template: string,
  resolver: ConnectionResolver,
  context: ConnectionResolutionContext,
  at: string | StoredKeyPlace = "environment",
): Promise<string> {
  const { path, storedKey } = typeof at === "string" ? { path: at, storedKey: undefined } : at;
  const references = locateReferences(template, path, { keys: storedKey !== undefined });
  if (references.length === 0) return template;

  const resolved = new Map<string, Promise<string>>();
  let cursor = 0;
  let result = "";
  for (const { reference, start, end } of references) {
    result += template.slice(cursor, start);
    const key = `${String(reference.key === true)}:${reference.slug}:${reference.value}`;
    let value = resolved.get(key);
    if (value === undefined) {
      value =
        reference.key === true && storedKey !== undefined
          ? storedKey(reference.slug)
          : Promise.resolve(resolver(reference.slug, reference.value, context));
      resolved.set(key, value);
    }
    result += await value;
    cursor = end;
  }
  return result + template.slice(cursor);
}
