import { parseDocument, type Document } from "yaml";
import { z } from "zod";

import { TriggerDocumentSchema, TriggerFilterSchema, type TriggerDocument } from "./schema.js";

const EditorEventFiltersSchema = z.looseObject({
  on: z.record(
    z.string(),
    z.looseObject({ filters: z.record(z.string(), z.unknown()).optional() }),
  ),
});

export interface ParsedEditorDocument {
  success: true;
  data: TriggerDocument;
  /** Filter keys the schema does not know, by event. */
  unknownFilters: Record<string, string[]>;
  source: Document;
}

export function parseEditorDocument(
  yaml: string,
): ParsedEditorDocument | { success: false; error: string } {
  const document = parseDocument(yaml, { compat: ["timestamp"] });
  const [error] = document.errors;
  if (error !== undefined) return { success: false, error: error.message };
  const raw: unknown = document.toJS();
  const parsed = TriggerDocumentSchema.safeParse(raw);
  if (parsed.success)
    return { success: true, data: parsed.data, unknownFilters: {}, source: document };

  return projectUnknownFilters(raw, document) ?? editorSchemaError(parsed.error);
}

function editorSchemaError(error: z.ZodError): {
  success: false;
  error: string;
} {
  const [issue] = error.issues;
  if (issue === undefined)
    throw new TypeError("Cannot read properties of undefined (reading 'path')");
  return { success: false, error: `${issue.path.join(".") || "YAML"}: ${issue.message}` };
}

// The editor can preserve unrecognized filter nodes without extending the saved schema.
function projectUnknownFilters(raw: unknown, document: Document): ParsedEditorDocument | undefined {
  const shape = EditorEventFiltersSchema.safeParse(raw);
  if (!shape.success) return undefined;
  const unknownFilters: Record<string, string[]> = {};
  const on = Object.fromEntries(
    Object.entries(shape.data.on).map(([event, definition]) => {
      if (definition.filters === undefined) return [event, definition];
      const known: [string, unknown][] = [];
      for (const entry of Object.entries(definition.filters)) {
        if (Object.hasOwn(TriggerFilterSchema.shape, entry[0])) known.push(entry);
        else (unknownFilters[event] ??= []).push(entry[0]);
      }
      return [event, { ...definition, filters: Object.fromEntries(known) }];
    }),
  );
  if (Object.keys(unknownFilters).length === 0) return undefined;
  const projected = TriggerDocumentSchema.safeParse({ ...shape.data, on });
  return projected.success
    ? { success: true, data: projected.data, unknownFilters, source: document }
    : undefined;
}
