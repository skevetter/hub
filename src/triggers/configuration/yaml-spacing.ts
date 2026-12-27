import { parseDocument, type Document } from "yaml";

/**
 * Writes an edited document back without restyling the lines the edit left alone.
 *
 * The serializer pads every flow collection, so `[a]` comes back as `[ a ]`. A line that differs
 * from an authored one only in that padding is returned as authored.
 */
export function writeKeepingSpacing(source: string, document: Document): string {
  const written = document.toString({ lineWidth: 0 });
  const authored = new Set(source.split("\n"));
  const bySqueezed = new Map([...authored].map((line) => [squeeze(line), line]));
  const restored = written
    .split("\n")
    .map((line) => (authored.has(line) ? line : (bySqueezed.get(squeeze(line)) ?? line)))
    .join("\n");
  // Spacing inside a block or quoted string is content, so the restored text must read the same.
  return reading(restored) === reading(written) ? restored : written;
}

function squeeze(line: string): string {
  return line.replace(/([[{]) +/g, "$1").replace(/ +([\]}])/g, "$1");
}

function reading(yaml: string): string {
  return JSON.stringify(parseDocument(yaml, { compat: ["timestamp"] }).toJS());
}
