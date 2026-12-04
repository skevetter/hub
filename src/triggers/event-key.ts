import { isAlias, isMap, isScalar, isSeq, parseDocument } from "yaml";

const EVENT_KEY = /^[a-z]+(?:\.[a-z_]+)+(?![\s\S])/u;

/**
 * The text of a plain scalar node. An alias is not one: it stands for text written elsewhere. A
 * scalar with an anchor is not one either: the document may reuse it as an env value or a prompt.
 */
function scalarText(node: unknown): string | undefined {
  return isScalar(node) && node.anchor === undefined && typeof node.value === "string"
    ? node.value
    : undefined;
}

function firstEventNode(declared: unknown): unknown {
  if (isMap(declared)) return declared.items.at(0)?.key;
  if (isSeq(declared)) return declared.items.at(0);
  return declared;
}

/**
 * The first event a stored trigger document declares under `on`, read from the parsed document so
 * text elsewhere in it (a prompt block, a quoted key) can never stand in for the event. An event
 * written as an alias, or with an anchor, is skipped, since it may be a value the author keeps elsewhere. Undefined
 * when the document does not parse or declares nothing shaped like an event.
 */
/** What a member is told in place of an event whose key the document reuses elsewhere. */
export const CONFIGURED_EVENT = "configured.event";

/**
 * Whether the first event under `on` is written as an alias or with an anchor, so the document
 * declares an event that `declaredTriggerEvent` will not name.
 */
export function declaresReusedEvent(yaml: string): boolean {
  try {
    const document = parseDocument(yaml);
    if (document.errors.length > 0) return false;
    const node = firstEventNode(document.get("on", true));
    return isAlias(node) || (isScalar(node) && node.anchor !== undefined);
  } catch {
    return false;
  }
}

export function declaredTriggerEvent(yaml: string): string | undefined {
  try {
    const document = parseDocument(yaml);
    if (document.errors.length > 0) return undefined;
    const key = scalarText(firstEventNode(document.get("on", true)));
    return key !== undefined && EVENT_KEY.test(key) ? key : undefined;
  } catch {
    return undefined;
  }
}
