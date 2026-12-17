import { isScalar, parseDocument, visit } from "yaml";

/**
 * Parses a compose file. The result and the refusals are those of `parse(text, { merge: true })`, but the time grows with the size of the text
 * and not with its square: the library compares every key with all earlier keys of its map, which holds the hub's event loop for many seconds
 * on a service with tens of thousands of environment entries. The keys are checked here with a set instead, and a repeated key is still refused
 * (compose refuses it too, and taking either value could judge another file than the one that runs).
 */
export function parseComposeYaml(text: string): unknown {
  const doc = parseDocument(text, { merge: true, uniqueKeys: false });
  if (doc.errors.length > 0) throw doc.errors[0];
  visit(doc, {
    Map(_, map) {
      const seen = new Set<unknown>();
      for (const { key } of map.items) {
        const id = isScalar(key) ? key.value : key;
        if (seen.has(id)) throw new Error("Map keys must be unique");
        seen.add(id);
      }
    },
  });
  return doc.toJS();
}
