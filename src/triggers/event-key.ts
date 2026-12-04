import { parseDocument } from "yaml";

const EVENT_KEY = /^[a-z]+(?:\.[a-z_]+)+(?![\s\S])/u;

function entry(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function firstKey(value: unknown): unknown {
  const first: unknown = Array.isArray(value) ? value[0] : value;
  return typeof first === "object" && first !== null ? Object.keys(first).at(0) : first;
}

/**
 * The first event a stored trigger document declares under `on`, read from the parsed document so
 * text elsewhere in it (a prompt block, a quoted key) can never stand in for the event. Undefined
 * when the document does not parse or declares nothing shaped like an event.
 */
export function declaredTriggerEvent(yaml: string): string | undefined {
  try {
    const document = parseDocument(yaml);
    if (document.errors.length > 0) return undefined;
    const key = firstKey(entry(document.toJS() as unknown, "on"));
    return typeof key === "string" && EVENT_KEY.test(key) ? key : undefined;
  } catch {
    return undefined;
  }
}
