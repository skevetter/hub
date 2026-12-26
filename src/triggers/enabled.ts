import { parseDocument } from "yaml";

/** The same document with only `enabled` set, so comments and layout survive. */
export function withEnabled(yaml: string, enabled: boolean): string {
  const document = parseDocument(yaml, { compat: ["timestamp"] });
  document.set("enabled", enabled);
  return document.toString({ lineWidth: 0 });
}
