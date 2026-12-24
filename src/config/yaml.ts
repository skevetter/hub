import { CORE_SCHEMA, loadAll, mergeTag } from "js-yaml";

// Authored configuration may use `<<` merge keys, which the YAML 1.2 core schema leaves out.
const schema = CORE_SCHEMA.withTags(mergeTag);

/**
 * Parses one authored YAML document. An empty file is `undefined`, so callers report their own
 * shape error for it. Throws on invalid input or more than one document.
 */
export function loadYaml(source: string): unknown {
  const documents = loadAll(source, { schema });
  if (documents.length > 1) throw new Error("expected a single YAML document");
  return documents[0];
}
