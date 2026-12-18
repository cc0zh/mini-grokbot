import { isCollection, parseDocument, visit } from "yaml";

/** Parse a single document and keep the result safe for tree-shaped consumers. */
export function parseYamlDocument(source: string, schema: "core" | "failsafe"): unknown {
  const doc = parseDocument(source, { schema, stringKeys: true, resolveKnownTags: false });
  // parseDocument reports extra documents as MULTIPLE_DOCS alongside syntax errors.
  if (doc.errors.length) throw doc.errors[0];
  visit(doc, {
    Alias(_key, alias, parents) {
      if (parents.some((node) => isCollection(node) && node.anchor === alias.source)) {
        throw new Error("Recursive YAML aliases are not supported");
      }
    },
  });
  return doc.toJS({ maxAliasCount: 32 });
}
